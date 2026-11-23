/**
 * End-to-end message-directive routing tests. Drives the real plugin through
 * claim, pre-step, request, error, projection replay and parent/child lineage.
 *
 * Run: node test/message-directives.test.mjs
 */
import { PLUGIN } from './paths.mjs';

const plugin = await import(PLUGIN);
let passed = 0;
let failed = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok && detail !== undefined) console.log(`        ${detail}`);
  ok ? passed++ : failed++;
};
const eq = (label, got, want) => check(label,
  JSON.stringify(got) === JSON.stringify(want),
  `got ${JSON.stringify(got)}; want ${JSON.stringify(want)}`);
const routeEq = (label, got, want) => check(label,
  got?.provider === want.provider && got?.model === want.model,
  `got ${got?.provider}/${got?.model}; want ${want.provider}/${want.model}`);

const PK = 'pku-corpus';
const OTHER = 'other-provider';
const MAIN = { provider: PK, model: 'main-tier' };
const MAIN2 = { provider: PK, model: 'main-tier-2' };
const PLAN = { provider: PK, model: 'planning-tier' };
const PLAN2 = { provider: PK, model: 'planning-tier-2' };
const EXEC = { provider: PK, model: 'execution-tier' };
const KIMI = { provider: PK, model: 'kimi-k3.1-pro' };
const GLM = { provider: PK, model: 'glm-5.3-prime' };
const COMPOSER = { provider: 'user-picked', model: 'composer-choice' };
const DEPLOY = { provider: PK, model: 'deployment-default' };
const CHINESE = '这个任务的主模型请使用@kimi-k3.1-pro来执行，理解模型用@glm-5.3-prime来执行';
const ENGLISH = 'Use @kimi-k3.1-pro as the main model and @glm-5.3-prime as the understanding model.';
const userText = (text) => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] });

const config = ({ mode = 'hybrid', pick = 'first', enabled = true } = {}) => ({
  enabled,
  pick,
  roles: {
    main: { models: [MAIN, MAIN2] },
    planning: { models: [PLAN, PLAN2, KIMI, GLM] },
    execution: { models: [EXEC] },
    vision: { models: [] },
  },
  strategy: { mode },
  update: { enabled: false },
});

function harness(raw = config(), shared = {}) {
  const handlers = new Map();
  const definitions = new Map();
  const agents = [];
  const children = [];
  const logs = [];
  let tool;
  const catalogModels = shared.catalogModels ?? new Map([
    [PK, [MAIN, MAIN2, PLAN, PLAN2, EXEC, KIMI, GLM]],
    [OTHER, []],
  ]);
  const services = {
    agents: {
      list: () => agents,
      get: (id) => agents.find((agent) => agent.id === id),
      isOwnedBy: (childId, owner) => children.some((child) => child.id === childId && child.parentId === owner.id),
    },
    subagents: { listChildren: async (parentId) => children.filter((child) => child.parentId === parentId) },
    subagentModelSelection: { current: () => ({ enabled: false, allowedModels: [] }) },
    planMode: { get: (agent) => ({ active: agent?.__plan === true }) },
    tools: { register: (value) => { tool = value; } },
    systemPrompt: { section: () => () => {} },
    llm: {
      listProviders: () => [...catalogModels.keys()].map((id) => ({ id, name: id })),
      listModels: async (provider) => (catalogModels.get(provider) ?? []).map((route) => ({ id: route.model, name: route.model })),
    },
    sessionProjections: {
      register: (definition) => { definitions.set(definition.key, definition); return () => {}; },
      stateOf(session, key) {
        const definition = definitions.get(key);
        if (definition === undefined) return undefined;
        let state = definition.init(session.header, session.inheritedEventCount ?? 0);
        for (const event of session.events) state = definition.apply(state, event);
        return state;
      },
    },
  };
  const ctx = {
    logger: () => ({
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      error: (message) => logs.push(['error', message]),
    }),
    get: (name) => services[name],
    on: (event, handler) => { handlers.set(event, handler); },
    inject: (deps, callback) => {
      const scoped = Object.create(ctx);
      for (const dep of deps) scoped[dep] = services[dep];
      callback(scoped);
    },
    effect: (fn) => { fn(); },
  };
  plugin.apply(ctx, raw);

  const addAgent = (id, opts = {}) => {
    const events = opts.events ?? [];
    const agent = {
      id,
      __plan: opts.plan === true,
      options: { ...(opts.options ?? DEPLOY) },
      current: opts.requestOnly === true ? undefined : { ...(opts.current ?? DEPLOY) },
      selections: [],
      status: 'running',
      session: {
        id,
        header: opts.subagent === true ? { origin: 'subagent' } : {},
        inheritedEventCount: opts.inheritedEventCount ?? 0,
        events,
        requestHeader: () => ({ config: agent.current ?? agent.options }),
      },
      inbox: { nextStep: [], nextTurn: [] },
    };
    if (opts.requestOnly !== true) {
      agent.model = {
        current: () => ({ ...agent.current }),
        select: (selection) => {
          agent.selections.push({ ...selection });
          agent.current = { ...selection };
        },
      };
    }
    agents.push(agent);
    if (opts.parentId !== undefined) {
      children.push({ id, parentId: opts.parentId, label: opts.label ?? '', mode: 'one-shot', createdAt: 1 });
    }
    return agent;
  };
  const claim = (agent, message) => handlers.get('agent/inbox/claimed')?.({ agent, message, turn: 1 });
  const preStep = (agent, messages) => handlers.get('agent/pre-step')?.(
    { agent, messages, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages }),
  );
  const request = (agent, resolved) => handlers.get('agent/request')(
    { agent, turn: 1, step: 1 }, async () => resolved ?? agent.current ?? agent.options,
  );
  const commit = (agent, message) => agent.session.events.push({ type: 'user/message', data: message });
  const requestError = (agent, code, downstream) => handlers.get('agent/request-error')(
    { agent, turn: 1, step: 1, failure: { code, message: code }, signal: { aborted: false } },
    async () => downstream,
  );
  const routes = () => tool.execute({ action: 'routes' });
  const report = () => tool.execute({ action: 'report' });
  const start = async (agent) => {
    handlers.get('subagent/start')?.({ id: agent.id });
    // The real event performs an async catalog lookup before the child usually
    // claims its first inbox item. Yield to that same microtask/turn boundary.
    await new Promise((resolve) => setImmediate(resolve));
  };
  const dispose = (agent) => {
    agents.splice(agents.indexOf(agent), 1);
    handlers.get('agent/disposed')?.({ agent });
  };
  return { addAgent, claim, preStep, request, commit, requestError, routes, report, start, dispose, logs, handlers, definitions };
}

// ===========================================================================
console.log('--- A. first-request Chinese and English pins (DSH 0.2) ---');
// ===========================================================================
for (const [label, text] of [['Chinese', CHINESE], ['English', ENGLISH]]) {
  const h = harness();
  const agent = h.addAgent(`a-${label}`, { current: COMPOSER });
  const message = userText(text);
  h.claim(agent, message);
  routeEq(`A1 ${label}: main pin is selected at the claim boundary`, agent.current, KIMI);
  const fixed = { ...agent.current };
  const out = await h.request(agent, fixed);
  check(`A2 ${label}: request returns the fixed object by identity`, out === fixed);
  h.commit(agent, message);
  agent.__plan = true;
  h.claim(agent, userText('请保持之前模型指定规则'));
  routeEq(`A3 ${label}: planning uses its own understanding/planning pin`, agent.current, GLM);
  agent.__plan = false;
  h.claim(agent, userText('Keep the previous model assignments.'));
  routeEq(`A4 ${label}: keep-previous prose retains the main pin`, agent.current, KIMI);
}

// ===========================================================================
console.log('\n--- B. composer precedence and unspecified roles ---');
// ===========================================================================
{
  const h = harness();
  const agent = h.addAgent('b1', { current: COMPOSER });
  h.claim(agent, userText('plain task'));
  routeEq('B1 no message pin: automatic main overrides the composer', agent.current, MAIN);
  h.claim(agent, userText('主模型请使用@kimi-k3.1-pro'));
  routeEq('B2 a main pin overrides the composer', agent.current, KIMI);
  agent.__plan = true;
  h.claim(agent, userText('continue with the same assignments'));
  routeEq('B3 unspecified planning remains automatic', agent.current, PLAN);
}

// ===========================================================================
console.log('\n--- C. durable replay, override and per-role clear ---');
// ===========================================================================
{
  const events = [];
  const first = harness();
  const original = first.addAgent('c1', { current: COMPOSER, events });
  const message = userText(CHINESE);
  first.claim(original, message);
  await first.request(original);
  first.commit(original, message);

  const resumed = harness(config(), {});
  const agent = resumed.addAgent('c1', { current: DEPLOY, events });
  resumed.claim(agent, userText('请保持之前模型指定规则'));
  routeEq('C1 restart/replay restores the main raw directive', agent.current, KIMI);
  agent.__plan = true;
  resumed.claim(agent, userText('Keep the previous model assignments.'));
  routeEq('C2 restart/replay restores the planning raw directive', agent.current, GLM);
  agent.__plan = false;
  resumed.claim(agent, userText('Set the main model to @main-tier-2.'));
  routeEq('C3 a later same-role directive overrides the old pin', agent.current, MAIN2);
  resumed.claim(agent, userText('主模型恢复自动分配'));
  routeEq('C4 clearing main restores its automatic route', agent.current, MAIN);
  agent.__plan = true;
  resumed.claim(agent, userText('continue'));
  routeEq('C5 clearing main does not clear the planning pin', agent.current, GLM);
}

// ===========================================================================
console.log('\n--- D. parent inheritance without model-authored authority ---');
// ===========================================================================
{
  const h = harness();
  const parent = h.addAgent('d-parent', { current: COMPOSER });
  h.claim(parent, userText(CHINESE));
  const planning = h.addAgent('d-planning', {
    subagent: true, parentId: parent.id, label: 'plan: design', current: COMPOSER,
  });
  const delegatedText = userText('Use @main-tier-2 as the planning model.');
  await h.start(planning);
  h.claim(planning, delegatedText);
  routeEq('D1 a planning child inherits the parent pin over its foreign route', planning.current, GLM);
  h.commit(planning, delegatedText);
  h.claim(planning, userText('continue'));
  routeEq('D2 a model-authored child brief cannot replace the user pin after replay', planning.current, GLM);
  const execution = h.addAgent('d-execution', {
    subagent: true, parentId: parent.id, label: 'implement the fix', current: KIMI,
  });
  await h.start(execution);
  h.claim(execution, userText('implement'));
  routeEq('D3 an unspecified execution role still follows automatic routing', execution.current, EXEC);
  h.dispose(parent);
  h.claim(planning, userText('continue after parent disposal'));
  routeEq('D4 a child outliving its parent retains the inherited pin', planning.current, GLM);
}
{
  const h = harness();
  const inheritedEvents = [{ type: 'user/message', data: userText(CHINESE) }];
  const parent = h.addAgent('d-fork-parent', { events: inheritedEvents });
  const fork = h.addAgent('d-fork', {
    subagent: true, parentId: parent.id, label: 'plan: continue the design',
    current: COMPOSER, events: inheritedEvents, inheritedEventCount: inheritedEvents.length,
  });
  await h.start(fork);
  h.dispose(parent);
  h.claim(fork, userText('continue'));
  routeEq('D5 fork replay reconstructs directives from the inherited event prefix', fork.current, GLM);
}
{
  const h = harness();
  const events = [{ type: 'user/message', data: userText(CHINESE) }];
  const parent = h.addAgent('d-live-parent', { events, plan: true });
  const fork = h.addAgent('d-live-fork', {
    subagent: true, parentId: parent.id, label: 'plan: follow updates',
    current: COMPOSER, events, inheritedEventCount: events.length,
  });
  await h.start(fork);
  h.claim(fork, userText('start'));
  routeEq('D6 fork starts with the inherited planning pin', fork.current, GLM);
  h.claim(parent, userText('理解模型请使用@main-tier-2'));
  h.claim(fork, userText('follow the update'));
  routeEq('D7 a live parent override beats the fork older replay', fork.current, MAIN2);
  h.claim(parent, userText('理解模型恢复自动分配'));
  h.claim(fork, userText('follow the clear'));
  routeEq('D8 a live parent clear also beats the fork older replay', fork.current, PLAN);
  h.dispose(parent);
  h.claim(fork, userText('continue after the clear'));
  routeEq('D9 the last parent snapshot preserves the clear after disposal', fork.current, PLAN);
}

// ===========================================================================
console.log('\n--- E. pins do not consume round-robin rotation ---');
// ===========================================================================
{
  const h = harness(config({ pick: 'round-robin' }));
  const agent = h.addAgent('e1', { current: COMPOSER });
  h.claim(agent, userText('主模型请使用@kimi-k3.1-pro'));
  h.claim(agent, userText('keep it'));
  routeEq('E1 repeated pinned turns stay on the same model', agent.current, KIMI);
  h.claim(agent, userText('主模型恢复自动分配'));
  routeEq('E2 the first automatic route after a pin is still rotation index zero', agent.current, MAIN);
  h.claim(agent, userText('next'));
  routeEq('E3 rotation advances only on the automatic request', agent.current, MAIN2);
}

// ===========================================================================
console.log('\n--- F. pinned failures never switch models ---');
// ===========================================================================
{
  const h = harness();
  const agent = h.addAgent('f1', { current: COMPOSER });
  h.claim(agent, userText('主模型请使用@kimi-k3.1-pro'));
  await h.request(agent);
  const selections = agent.selections.length;
  eq('F1 a pinned SERVER failure is terminal for manager failover',
    await h.requestError(agent, 'SERVER'), undefined);
  eq('F2 failure does not record another model selection', agent.selections.length, selections);
  h.claim(agent, userText('keep'));
  routeEq('F3 the next step remains pinned', agent.current, KIMI);
  const retry = { kind: 'retry' };
  check('F4 downstream same-model recovery remains authoritative',
    await h.requestError(agent, 'RATE_LIMIT', retry) === retry);
}
{
  const h = harness();
  const agent = h.addAgent('f2', { plan: true });
  h.claim(agent, userText('design'));
  await h.request(agent);
  await h.requestError(agent, 'SERVER');
  routeEq('F5 an unpinned role keeps its existing failover behavior', agent.current, PLAN2);
}

// ===========================================================================
console.log('\n--- G. request-only DSH 0.1 fallback ---');
// ===========================================================================
{
  const h = harness();
  const agent = h.addAgent('g1', { requestOnly: true, options: COMPOSER });
  await h.preStep(agent, [userText('主模型请使用@kimi-k3.1-pro')]);
  routeEq('G1 pre-step observes the directive and request-time routing applies it',
    await h.request(agent, COMPOSER), KIMI);
}

// ===========================================================================
console.log('\n--- H. disabled and advisory modes remain observe-only ---');
// ===========================================================================
for (const [label, raw] of [
  ['disabled', config({ enabled: false })],
  ['advisory', config({ mode: 'advisory' })],
]) {
  const h = harness(raw);
  const agent = h.addAgent(`h-${label}`, { current: COMPOSER });
  h.claim(agent, userText('主模型请使用@kimi-k3.1-pro'));
  routeEq(`H1 ${label}: claim does not select a route`, agent.current, COMPOSER);
  routeEq(`H2 ${label}: request is untouched`, await h.request(agent, COMPOSER), COMPOSER);
}

// ===========================================================================
console.log('\n--- I. ambiguity, unknown ids, qualified escape and diagnostics ---');
// ===========================================================================
{
  const catalogModels = new Map([
    [PK, [MAIN, MAIN2, PLAN, PLAN2, EXEC, KIMI, GLM]],
    [OTHER, [KIMI]],
  ]);
  const h = harness(config(), { catalogModels });
  await h.routes(); // settle provider discovery, making the duplicate authoritative
  const agent = h.addAgent('i1', { current: COMPOSER });
  h.claim(agent, userText('主模型请使用@kimi-k3.1-pro'));
  routeEq('I1 duplicate bare ids never pick the first provider', agent.current, COMPOSER);
  check('I2 ambiguity emits an actionable warning',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('ambiguous') && message.includes('@provider/model')),
    h.logs.map(([, message]) => message).join(' | '));
  h.claim(agent, userText('主模型请使用@missing-model'));
  routeEq('I3 an unknown bare id preserves the current route', agent.current, COMPOSER);
  h.claim(agent, userText('主模型请使用@pku-corpus/kimi-k3.1-pro'));
  routeEq('I4 provider-qualified syntax resolves despite bare-id ambiguity', agent.current, KIMI);
  await h.request(agent);
  const report = await h.report();
  check('I5 the report exposes active message pins',
    report.includes('Message model directives') && report.includes('main=@pku-corpus/kimi-k3.1-pro'),
    report.slice(0, 600));
}

// ===========================================================================
console.log('\n--- J. discovery preserves configured reasoning effort ---');
// ===========================================================================
{
  const raw = config();
  raw.roles.planning.models = raw.roles.planning.models.map((route) =>
    route.model === KIMI.model ? { ...route, reasoningEffort: 'high' } : route);
  const h = harness(raw);
  await h.routes();
  const agent = h.addAgent('j1', { current: COMPOSER });
  h.claim(agent, userText('主模型请使用@kimi-k3.1-pro'));
  eq('J1 catalog refresh cannot erase the role route reasoning effort',
    agent.current, { ...KIMI, reasoningEffort: 'high' });
}

console.log(`\nTALLY: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
