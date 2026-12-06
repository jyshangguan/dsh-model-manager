/**
 * Pin × command interaction suite for @darkbear9494/dsh-model-manager.
 *
 * The merge brought two features together that neither side had tested in
 * combination:
 *   - message-authored @model directives (session-persistent role pins, parsed
 *     by `modelDirectivesInMessages`, resolved by `candidateForAgent`), and
 *   - the commands `/readimage` (vision role, one turn), `/quicktask`
 *     (execution role) and `/hardtask` (planning role) — the last two are
 *     STICKY MODES since 0.10.0, latched by `noteCommandGesture` and dropped
 *     at mode exit (`/name off`, or the session's disposal).
 *
 * The merged contract this suite pins: the COMMAND decides which role a turn
 * runs on; the PIN decides which model that role uses. A pinned role therefore
 * still answers its command, but with the pinned model rather than the head of
 * the role's configured list. A pin on one role is never consumed by a command
 * on another role. Pins suppress failover (`onRequestError`'s `seen.pinned` /
 * `directiveForRole` guard); an unpinned commanded turn keeps its role's
 * failover chain. Under the new policy a composer hand-pick no longer vetoes
 * routing — the mode hands the pick back when it ENDS, but the next plain turn
 * routes by role again. A latched mode outranks plan mode, planning skills and
 * message pins for the session's turns (mode turns are forced), and the pin
 * answers again once the mode is off.
 *
 * The harness reuses the engine-driving pattern of message-directives.test.mjs
 * (catalog service, projection fold, claim/pre-step/request/request-error seams)
 * and the command pattern of readimage/quicktask.test.mjs (commands service,
 * `followup` capture, claim/pre-step latches). It asserts on real `select`
 * events, log reason text and the model_manager report/usage surfaces — never
 * on tautologies.
 *
 * Run: node test/pin-command.test.mjs   (or: npm test)
 */
import { PLUGIN } from './paths.mjs';

const plugin = await import(PLUGIN);

// ---------------------------------------------------------------------------
// assertion machinery (same shape as the sibling suites)
// ---------------------------------------------------------------------------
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
const hasLog = (h, level, ...fragments) => check(
  `log[${level}] contains ${fragments.map((f) => JSON.stringify(f)).join(' + ')}`,
  h.logs.some(([lvl, message]) => lvl === level && fragments.every((f) => message.includes(f))),
  h.logs.map(([, m]) => m).join(' | '));

// ---------------------------------------------------------------------------
// mock world
// ---------------------------------------------------------------------------
const PK = 'pku-corpus';
// Two models per commanded role so "the pinned model" is provably NOT the head
// of the role list, and a failover chain has somewhere to advance to.
const MAIN = { provider: PK, model: 'main-tier' };
const MAIN2 = { provider: PK, model: 'main-tier-2' };
const PLAN = { provider: PK, model: 'planning-tier' };
const EXEC = { provider: PK, model: 'execution-tier' };
const EXEC2 = { provider: PK, model: 'execution-tier-2' };
const VISION = { provider: PK, model: 'vision-tier' };
const VISION2 = { provider: PK, model: 'vision-tier-2' };
// Catalog-only pin targets: advertised by the provider but absent from every
// role list, so a pin landing on one proves the user's exact choice was honoured
// rather than a different index into the configured chain.
const VPIN = { provider: PK, model: 'vision-pinned' };
const MPIN = { provider: PK, model: 'main-pinned' };
const EPIN = { provider: PK, model: 'execution-pinned' };
const DEFAULT_ROUTE = { provider: PK, model: 'session-default' };
const COMPOSER = { provider: 'user-picked', model: 'composer-choice' };
const IMG = { type: 'image', url: 'data:image/png;base64,AAAA' };

const CATALOG = [MAIN, MAIN2, PLAN, EXEC, EXEC2, VISION, VISION2, VPIN, MPIN, EPIN];

const config = (overrides = {}) => ({
  enabled: true,
  pick: 'first',
  roles: {
    main: { models: [MAIN, MAIN2] },
    planning: { models: [PLAN] },
    execution: { models: [EXEC, EXEC2] },
    vision: { models: [VISION, VISION2] },
  },
  strategy: { mode: 'hybrid' },
  update: { enabled: false },
  ...overrides,
});

const userText = (text) => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
const ev = (type, data) => ({ type, data });
const modelsOf = (agent) => agent.selections.map((s) => s.model);

/**
 * One engine with the seams both features need. `requestHeader` reflects the
 * route the step fixed (the manager's last selection), which is what the
 * failover anchor reads; a 0.1.x agent omits the selection surface entirely.
 */
function harness(raw = config(), shared = {}) {
  const handlers = new Map();
  const registrations = [];
  const definitions = new Map();
  const roster = [];
  const childRows = [];
  const logs = [];
  const commands = [];
  const sections = [];
  const tools = [];
  const catalogModels = shared.catalogModels ?? new Map([[PK, CATALOG]]);
  const services = {
    agents: {
      list: () => roster.slice(),
      get: (id) => roster.find((agent) => agent.id === id),
      isOwnedBy: (childId, owner) => childRows.some((row) => row.id === childId && row.parentId === owner.id),
    },
    subagents: { listChildren: async (parentId) => childRows.filter((row) => row.parentId === parentId) },
    subagentModelSelection: { current: () => ({ enabled: false, allowedModels: [] }) },
    planMode: { get: (agent) => ({ active: agent?.__plan === true }) },
    tools: { register: (tool) => { tools.push(tool); } },
    systemPrompt: { section: (section) => { sections.push(section); return () => {}; } },
    commands: {
      register: (definition) => {
        const entry = { definition, disposed: false };
        commands.push(entry);
        return () => { entry.disposed = true; };
      },
    },
    llm: {
      listProviders: () => [...catalogModels.keys()].map((id) => ({ id, name: id })),
      listModels: async (provider) => (catalogModels.get(provider) ?? []).map((r) => ({ id: r.model, name: r.model })),
    },
    sessionProjections: {
      register: (definition) => { definitions.set(definition.key, definition); return () => {}; },
      stateOf(session, key) {
        const definition = definitions.get(key);
        if (definition === undefined) return undefined;
        let state = definition.init(session.header, session.inheritedEventCount ?? 0);
        for (const event of Array.isArray(session.events) ? session.events : []) {
          state = definition.apply(state, event);
        }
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
    on: (event, handler, opts) => { handlers.set(event, handler); registrations.push({ event, opts }); },
    inject: (deps, cb) => {
      const scoped = Object.create(ctx);
      let ready = true;
      for (const dep of deps) {
        if (services[dep] === undefined) ready = false;
        scoped[dep] = services[dep];
      }
      if (ready) cb(scoped);
    },
    effect: (fn) => { fn(); },
  };
  plugin.apply(ctx, raw);

  /** A DSH 0.2.x agent with a selection surface and a command inbox. */
  const modelAgent = (id, opts = {}) => {
    const events = opts.events ?? [];
    const agent = {
      id,
      __plan: opts.plan === true,
      options: { ...(opts.options ?? DEFAULT_ROUTE) },
      current: opts.current === undefined ? undefined : { ...opts.current },
      status: 'running',
      selections: [],
      forwarded: [],
      session: {
        id,
        header: opts.subagent === true ? { origin: 'subagent' } : {},
        inheritedEventCount: opts.inheritedEventCount ?? 0,
        events,
        // The loop fixes the header at step preparation from the selected route.
        requestHeader: () => ({ config: agent.current ?? agent.options }),
      },
      inbox: { nextStep: [], nextTurn: [] },
    };
    agent.model = {
      current: () => (agent.current === undefined ? { ...agent.options } : { ...agent.current }),
      select: (selection) => {
        agent.selections.push({ ...selection });
        agent.current = { ...selection };
      },
    };
    agent.followup = (message) => { agent.forwarded.push(message); };
    roster.push(agent);
    if (opts.parentId !== undefined) {
      childRows.push({ id, parentId: opts.parentId, label: opts.label ?? '', mode: 'one-shot', createdAt: 1 });
    }
    return agent;
  };

  /** A DSH 0.1.x agent: no selection surface, routing stays in the request. */
  const requestAgent = (id, opts = {}) => {
    const agent = {
      id,
      options: { ...(opts.options ?? DEFAULT_ROUTE) },
      status: 'running',
      session: { id, header: {}, inheritedEventCount: 0, events: opts.events ?? [] },
      inbox: { nextStep: [], nextTurn: [] },
    };
    roster.push(agent);
    return agent;
  };

  const claim = (agent, message, turn = 1) =>
    handlers.get('agent/inbox/claimed')?.({ agent, message, turn });
  const preStep = (agent, messages, opts = {}) => handlers.get('agent/pre-step')(
    { agent, messages, turn: opts.turn ?? 1, step: opts.step ?? 1, signal: undefined },
    async () => opts.decision ?? { kind: 'enter', messages: [] },
  );
  const request = (agent, resolved, turn = 1, step = 1) => handlers.get('agent/request')(
    { agent, turn, step, signal: undefined },
    async () => resolved ?? agent.current ?? agent.options,
  );
  const requestError = (agent, code, opts = {}) => handlers.get('agent/request-error')(
    { agent, turn: opts.turn ?? 1, step: opts.step ?? 1,
      failure: { code, message: code }, signal: { aborted: false } },
    async () => opts.downstream,
  );
  const commit = (agent, message) => agent.session.events.push(ev('user/message', message));
  const emit = (event, ...args) => handlers.get(event)?.(...args);
  const tool = () => tools.find((candidate) => candidate.name === 'model_manager');
  const command = (name) => commands.find((entry) => entry.definition.name === name && !entry.disposed)?.definition;

  return {
    handlers, registrations, definitions, roster, childRows, logs, commands, sections,
    modelAgent, requestAgent, claim, preStep, request, requestError, commit, emit, tool, command,
    routes: () => tool().execute({ action: 'routes' }),
    report: () => tool().execute({ action: 'report' }),
    usage: () => tool().execute({ action: 'usage' }),
  };
}

// ===========================================================================
console.log('--- 1. vision pin + /readimage: the commanded turn rides the pinned model ---');
// ===========================================================================
{
  const h = harness();
  await h.routes(); // settle provider discovery so the catalog-only pin resolves
  const a = h.modelAgent('s1');
  const pinMsg = userText('视觉模型请使用@pku-corpus/vision-pinned');

  // Turn 1: a plain message establishes the vision pin; the turn itself is main.
  h.claim(a, pinMsg, 1);
  routeEq('1.1 the pin message turn still routes main (vision pin does not move main)', a.current, MAIN);
  hasLog(h, 'info', 'vision pinned to @pku-corpus/vision-pinned');
  h.commit(a, pinMsg);

  // Turn 2: /readimage commands the vision role, which answers with the PIN.
  const cmdMsg = userText('/readimage what is in this picture?');
  h.claim(a, cmdMsg, 2);
  eq('1.2 the commanded turn selects the pinned vision model, not the role-list head',
    a.selections.at(-1), VPIN);
  check('1.3 the vision role-list head was never selected',
    !a.selections.some((s) => s.model === VISION.model), JSON.stringify(modelsOf(a)));
  hasLog(h, 'info', 'selected pku-corpus/vision-pinned', '(vision)', 'command:readimage');
  await h.preStep(a, [cmdMsg], { turn: 2, step: 1 });
  check('1.4 the first pre-step does not reselect the pinned route', a.selections.length === 2,
    `${a.selections.length} selections`);
  const fixed = { ...VPIN };
  const out = await h.request(a, fixed, 2, 1);
  check('1.5 the 0.2 request returns the step-fixed pinned route by identity', out === fixed);
  // A tool-loop step of the same turn stays on the pin.
  await h.preStep(a, [], { turn: 2, step: 2 });
  routeEq('1.6 a later step of the commanded turn keeps the pinned vision model', a.current, VPIN);
  check('1.7 the later step does not reselect', a.selections.length === 2);
  await h.request(a, { ...VPIN }, 2, 2);
  const usage = await h.usage();
  check('1.8 usage records the vision role on the pinned model for the commanded turn',
    usage.includes('vision  pku-corpus/vision-pinned') && usage.includes('2 req'), usage);
  const report = await h.report();
  check('1.9 the report shows the persisting vision pin',
    report.includes('vision=@pku-corpus/vision-pinned') && report.includes('(pinned; no rotation or failover)'),
    report.slice(0, 400));
  check('1.10 the report shows the read-image command trigger',
    report.includes('Read-image command:') && report.includes('→ /readimage'), report.slice(0, 400));

  // Turn 3: a plain turn ends the command and routes main; the pin survives.
  h.claim(a, userText('thanks, now fix the bug'), 3);
  eq('1.11 the next plain turn selects main again', a.selections.at(-1), MAIN);
  routeEq('1.12 the plain turn rides main, unaffected by the vision pin', a.current, MAIN);
  // The report's command block reads the last REQUEST's trigger, so the plain
  // turn must actually run before its 'main' trigger replaces the command one.
  await h.request(a, { ...MAIN }, 3, 1);
  const reportAfter = await h.report();
  check('1.13 the vision pin is still listed after the commanded turn ended',
    reportAfter.includes('vision=@pku-corpus/vision-pinned'), reportAfter.slice(0, 400));
  check('1.14 the command trigger block is gone once a plain turn served',
    !reportAfter.includes('Read-image command:'),
    reportAfter.split('\n').find((l) => l.includes('Read-image')) ?? '(none)');

  // Turn 4: a fresh /readimage still answers with the surviving pin.
  h.claim(a, userText('/readimage another image'), 4);
  eq('1.15 a later commanded turn still uses the surviving vision pin', a.selections.at(-1), VPIN);
}

{
  // Durable replay: after a restart the pin folds from the session log and a
  // fresh gesture commands a fresh turn onto the same pinned model.
  const events = [];
  const first = harness();
  const original = first.modelAgent('s1r', { events });
  const pinMsg = userText('视觉模型请使用@pku-corpus/vision-pinned');
  first.claim(original, pinMsg, 1);
  first.commit(original, pinMsg);
  const cmdMsg = userText('/readimage look');
  first.claim(original, cmdMsg, 2);
  first.commit(original, cmdMsg);

  const resumed = harness();
  const a = resumed.modelAgent('s1r', { events });
  resumed.claim(a, userText('/readimage after restart'), 1);
  eq('1.16 restart replay restores the vision pin onto a fresh commanded turn',
    a.selections.at(-1), VPIN);
}

// ===========================================================================
console.log('\n--- 2. main pin + /quicktask: the command switches role, the main pin is untouched ---');
// ===========================================================================
{
  const h = harness();
  await h.routes();
  const a = h.modelAgent('s2');
  const pinMsg = userText('主模型请使用@pku-corpus/main-pinned');
  h.claim(a, pinMsg, 1);
  eq('2.1 the main pin is selected on its own turn', a.selections.at(-1), MPIN);
  h.commit(a, pinMsg);

  // /quicktask switches the session to the EXECUTION role; the main pin must
  // not leak into it, and the latched mode keeps that role on every later turn.
  h.claim(a, userText('/quicktask rename this variable'), 2);
  eq('2.2 the commanded turn switches to the execution role route', a.selections.at(-1), EXEC);
  check('2.3 the execution turn did NOT ride the main pin', a.current?.model !== MPIN.model,
    JSON.stringify(a.current));
  hasLog(h, 'info', 'selected pku-corpus/execution-tier', '(execution)', 'mode:quick');
  await h.request(a, { ...EXEC }, 2, 1);
  const reportMid = await h.report();
  check('2.4 the main pin survives the execution command (not consumed)',
    reportMid.includes('main=@pku-corpus/main-pinned'), reportMid.slice(0, 400));
  check('2.5 the report shows the latched quick mode, not a command trigger',
    reportMid.includes('Quick/Hard mode:') && reportMid.includes('→ quick')
      && !reportMid.includes('Quick-task command:'), reportMid.slice(0, 400));

  // While the mode is latched the pinned main role does NOT take the session
  // back: a mode turn is forced, so the mode role wins until the mode is off.
  const beforePlain = a.selections.length;
  h.claim(a, userText('back to the real work'), 3);
  routeEq('2.6 the next plain turn stays on the execution role, not the main pin', a.current, EXEC);
  check('2.7 the latched turn reselects nothing', a.selections.length === beforePlain,
    `${beforePlain} -> ${a.selections.length}`);
  // `/quicktask off` drops the mode; the main pin answers again.
  eq('2.8 `/quicktask off` exits the mode',
    h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] }), { kind: 'success' });
  h.claim(a, userText('back to the real work, again'), 4);
  eq('2.9 the turn after the exit returns to the pinned main model', a.selections.at(-1), MPIN);
  eq('2.10 the full selection sequence is main-pin -> execution -> main-pin',
    modelsOf(a), [MPIN.model, EXEC.model, MPIN.model]);
  const reportAfter = await h.report();
  check('2.11 the report drops the mode block once the mode is off',
    !reportAfter.includes('Quick/Hard mode:'), reportAfter.slice(0, 400));
}

// ===========================================================================
console.log('\n--- 3. execution pin + /quicktask: the commanded turn rides the pinned execution model ---');
// ===========================================================================
{
  const h = harness();
  await h.routes();
  const a = h.modelAgent('s3');
  const pinMsg = userText('执行模型请使用@pku-corpus/execution-pinned');
  h.claim(a, pinMsg, 1);
  routeEq('3.1 the execution pin message turn still routes main', a.current, MAIN);
  h.commit(a, pinMsg);

  h.claim(a, userText('/quicktask do the quick thing'), 2);
  eq('3.2 the commanded turn uses the pinned execution model, not the role-list head',
    a.selections.at(-1), EPIN);
  check('3.3 the execution role-list head was never selected',
    !a.selections.some((s) => s.model === EXEC.model), JSON.stringify(modelsOf(a)));
  hasLog(h, 'info', 'selected pku-corpus/execution-pinned', '(execution)', 'mode:quick');
  const out = await h.request(a, { ...EPIN }, 2, 1);
  routeEq('3.4 the commanded request rides the pinned execution model', out, EPIN);
  const report = await h.report();
  check('3.5 the report records the execution pin as a message directive',
    report.includes('execution=@pku-corpus/execution-pinned') && report.includes('message directive'),
    report.slice(0, 400));

  // The latched mode keeps the pinned execution role on later turns.
  const beforePlain = a.selections.length;
  h.claim(a, userText('now something bigger'), 3);
  routeEq('3.6 the next plain turn stays on the pinned execution model', a.current, EPIN);
  check('3.6b the latched turn reselects nothing', a.selections.length === beforePlain,
    `${beforePlain} -> ${a.selections.length}`);
  eq('3.6c `/quicktask off` exits the mode',
    h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] }), { kind: 'success' });
  h.claim(a, userText('now something bigger, really'), 4);
  eq('3.7 the turn after the exit routes main (the execution pin only binds execution)',
    a.selections.at(-1), MAIN);
  const reportAfter = await h.report();
  check('3.8 the execution pin persists after the mode ended',
    reportAfter.includes('execution=@pku-corpus/execution-pinned'), reportAfter.slice(0, 400));
}

// ===========================================================================
console.log('\n--- 4. failover interaction: unpinned commanded turns fail over, pinned ones do not ---');
// ===========================================================================
{
  // Unpinned /readimage turn: a SERVER failure advances the vision chain.
  const h = harness();
  const a = h.modelAgent('s4a');
  h.claim(a, userText('/readimage look at this'), 1);
  eq('4.1 the unpinned commanded turn selects the vision head', a.selections.at(-1), VISION);
  await h.request(a, { ...VISION }, 1, 1);
  const before = a.selections.length;
  const decision = await h.requestError(a, 'SERVER', { turn: 1, step: 1 });
  eq('4.2 on 0.2 the failover returns no retry (the step route is fixed)', decision, undefined);
  eq('4.3 failover selects the next vision model', a.selections.at(-1), VISION2);
  check('4.4 exactly one failover selection was recorded', a.selections.length === before + 1,
    `${a.selections.length} selections`);
  hasLog(h, 'warn', 'failover: vision', 'pku-corpus/vision-tier failed (SERVER)', 'pku-corpus/vision-tier-2');
  // A later step of the same commanded turn keeps the failover destination.
  await h.preStep(a, [], { turn: 1, step: 2 });
  routeEq('4.5 the commanded turn keeps the failover destination on its next step', a.current, VISION2);
  check('4.6 the next step does not reselect', a.selections.length === before + 1);
  await h.request(a, { ...VISION2 }, 1, 2);
  h.claim(a, userText('plain again'), 2);
  eq('4.7 the turn after the commanded failover turn routes main', a.selections.at(-1), MAIN);
}

{
  // Pinned /readimage turn: the same failure is suppressed; the cursor stays put.
  const h = harness();
  await h.routes();
  const a = h.modelAgent('s4b');
  // Pin vision to the SECOND configured model, so suppression is proven even
  // though the pinned model lives inside the failover chain.
  h.claim(a, userText('视觉模型请使用@pku-corpus/vision-tier-2'), 1);
  h.claim(a, userText('/readimage look at this'), 2);
  eq('4.8 the pinned commanded turn selects the pinned vision model', a.selections.at(-1), VISION2);
  await h.request(a, { ...VISION2 }, 2, 1);
  const before = a.selections.length;
  const decision = await h.requestError(a, 'SERVER', { turn: 2, step: 1 });
  eq('4.9 a pinned commanded failure is terminal for manager failover', decision, undefined);
  check('4.10 no failover selection was recorded', a.selections.length === before,
    `${a.selections.length} selections`);
  routeEq('4.11 the pinned model is unchanged after the failure', a.current, VISION2);
  hasLog(h, 'info', 'failover suppressed', '(vision)', 'a direct message directive requires the specified model to remain unchanged');
  check('4.12 no failover switch was logged',
    !h.logs.some(([lvl, m]) => lvl === 'warn' && m.includes('failover: vision')),
    h.logs.map(([, m]) => m).join(' | '));
  // Clear the pin, then a fresh /readimage must start at the chain head again:
  // proof the suppressed failure never advanced the vision failover cursor.
  h.claim(a, userText('视觉模型恢复自动分配'), 3);
  h.claim(a, userText('/readimage look again'), 4);
  eq('4.13 after the pin is cleared the vision cursor is still at index zero',
    a.selections.at(-1), VISION);
}

// ===========================================================================
console.log('\n--- 5. clearing a pin returns the commanded turn to role-config routing ---');
// ===========================================================================
{
  const h = harness();
  await h.routes();
  const a = h.modelAgent('s5');
  h.claim(a, userText('视觉模型请使用@pku-corpus/vision-pinned'), 1);
  h.claim(a, userText('/readimage first'), 2);
  eq('5.1 while pinned, the commanded turn rides the pin', a.selections.at(-1), VPIN);
  // The clear gesture removes the vision pin.
  h.claim(a, userText('视觉模型恢复自动分配'), 3);
  hasLog(h, 'info', 'vision returns to automatic role routing');
  const reportCleared = await h.report();
  check('5.2 the report no longer lists a vision pin after the clear',
    !reportCleared.includes('vision=@pku-corpus/vision-pinned'), reportCleared.slice(0, 400));
  // A fresh commanded turn now uses the role-config head.
  h.claim(a, userText('/readimage second'), 4);
  eq('5.3 after the clear the commanded turn routes the vision role-list head',
    a.selections.at(-1), VISION);
  check('5.4 the catalog-only pin model is no longer selected',
    !a.selections.slice(-1).some((s) => s.model === VPIN.model), JSON.stringify(modelsOf(a)));
}

// ===========================================================================
console.log('\n--- 6. the legacy 0.1.x request-rewrite transport honours pin × command ---');
// ===========================================================================
{
  // vision pin + /readimage on a harness with no selection surface.
  const h = harness();
  await h.routes();
  const a = h.requestAgent('s6a');
  await h.preStep(a, [userText('视觉模型请使用@pku-corpus/vision-pinned')], { turn: 1, step: 1 });
  const t1 = await h.request(a, { ...DEFAULT_ROUTE }, 1, 1);
  routeEq('6.1 the 0.1 pin-message turn rewrites to main', t1, MAIN);
  await h.preStep(a, [userText('/readimage read this')], { turn: 2, step: 1 });
  check('6.2 pre-step records no selection on a 0.1 agent', a.selections === undefined);
  const t2 = await h.request(a, { ...DEFAULT_ROUTE }, 2, 1);
  routeEq('6.3 the 0.1 commanded turn rewrites to the pinned vision model', t2, VPIN);
  const report = await h.report();
  check('6.4 the 0.1 rewrite is recorded as a pinned message directive',
    report.includes('message directive (pinned)') && report.includes('pku-corpus/vision-pinned'),
    report.slice(0, 400));
  await h.preStep(a, [], { turn: 3, step: 1 });
  const t3 = await h.request(a, { ...DEFAULT_ROUTE }, 3, 1);
  routeEq('6.5 the next 0.1 turn returns to main, the vision pin intact', t3, MAIN);
  const reportAfter = await h.report();
  check('6.6 the vision pin persists across the 0.1 commanded turn',
    reportAfter.includes('vision=@pku-corpus/vision-pinned'), reportAfter.slice(0, 400));
}

{
  // main pin + /quicktask on 0.1: the command rewrites to execution, main pin kept.
  const h = harness();
  await h.routes();
  const a = h.requestAgent('s6b');
  await h.preStep(a, [userText('主模型请使用@pku-corpus/main-pinned')], { turn: 1, step: 1 });
  const t1 = await h.request(a, { ...DEFAULT_ROUTE }, 1, 1);
  routeEq('6.7 the 0.1 main pin applies on its own turn', t1, MPIN);
  await h.preStep(a, [userText('/quicktask rename this')], { turn: 2, step: 1 });
  const t2 = await h.request(a, { ...DEFAULT_ROUTE }, 2, 1);
  routeEq('6.8 the 0.1 commanded turn rewrites to execution (not the main pin)', t2, EXEC);
  const report = await h.report();
  check('6.9 the 0.1 execution rewrite is recorded as the quick-task mode application',
    report.includes('applied (quick-task mode)'), report.slice(0, 400));
  // The legacy mode keeps the execution role on later turns too.
  const t3 = await h.request(a, { ...DEFAULT_ROUTE }, 3, 1);
  routeEq('6.10 the next 0.1 turn stays on execution while the mode is latched', t3, EXEC);
  // The plain-text off at the pre-step is the legacy exit; the main pin answers.
  await h.preStep(a, [userText('/quicktask off')], { turn: 3, step: 1 });
  const t4 = await h.request(a, { ...DEFAULT_ROUTE }, 3, 1);
  routeEq('6.10b after the mode exits the 0.1 turn returns to the pinned main model', t4, MPIN);
}

{
  // An unpinned 0.1 commanded turn keeps the role failover chain (retry transport).
  const h = harness();
  const a = h.requestAgent('s6c');
  await h.preStep(a, [userText('/readimage look')], { turn: 1, step: 1 });
  const t1 = await h.request(a, { ...DEFAULT_ROUTE }, 1, 1);
  routeEq('6.11 the unpinned 0.1 commanded turn rewrites to the vision head', t1, VISION);
  const decision = await h.requestError(a, 'SERVER', { turn: 1, step: 1 });
  eq('6.12 the 0.1 failover asks the loop to re-run the step', decision, { kind: 'retry' });
  hasLog(h, 'warn', 'failover: vision', 're-running the step on pku-corpus/vision-tier-2');
  const retry = await h.request(a, { ...DEFAULT_ROUTE }, 1, 1);
  routeEq('6.13 the re-run 0.1 commanded step uses the next vision model', retry, VISION2);
}

// ===========================================================================
console.log('\n--- 7. a role directive inside the forwarded command line builds a pin normally ---');
// ===========================================================================
{
  const h = harness();
  await h.routes();
  const a = h.modelAgent('s7');
  // The real command handler forwards ONE frozen user message, token included.
  const result = h.command('readimage').handler({
    agent: a, rawInput: ' 顺便把视觉模型设为@pku-corpus/vision-pinned', attachments: [IMG], signal: undefined,
  });
  eq('7.1 the command handler succeeds', result, { kind: 'success' });
  check('7.2 exactly one message was forwarded', a.forwarded.length === 1, `${a.forwarded.length}`);
  const forwarded = a.forwarded[0];
  eq('7.3 the forwarded line keeps the token and the directive verbatim',
    forwarded?.content?.[0]?.text, '/readimage 顺便把视觉模型设为@pku-corpus/vision-pinned');
  check('7.4 the image attachment rides along unchanged', forwarded?.content?.[1] === IMG);

  // Claiming the forwarded message both binds the command AND parses the pin,
  // exactly as an ordinary typed message would.
  h.claim(a, forwarded, 1);
  hasLog(h, 'info', 'vision pinned to @pku-corpus/vision-pinned');
  eq('7.5 the commanded turn rides the freshly parsed pin', a.selections.at(-1), VPIN);
  hasLog(h, 'info', '(vision)', 'command:readimage');
  const out = await h.request(a, { ...VPIN }, 1, 1);
  routeEq('7.6 the commanded request is not broken by the embedded directive', out, VPIN);
  const report = await h.report();
  check('7.7 the report shows both the pin and the command trigger together',
    report.includes('vision=@pku-corpus/vision-pinned') && report.includes('Read-image command:'),
    report.slice(0, 400));
  // The pin behaves like any message pin: it persists into the next plain turn's
  // diagnostics and a later commanded turn, while main routing is unaffected.
  h.claim(a, userText('plain follow-up'), 2);
  eq('7.8 the next plain turn routes main (the embedded pin was vision-only)',
    a.selections.at(-1), MAIN);
  h.claim(a, userText('/readimage later image'), 3);
  eq('7.9 a later commanded turn still uses the pin built from the command line',
    a.selections.at(-1), VPIN);
}

{
  // The /quicktask sibling: an execution directive in the forwarded line pins
  // execution and the commanded turn rides it.
  const h = harness();
  await h.routes();
  const a = h.modelAgent('s7b');
  const result = h.command('quicktask').handler({
    agent: a, rawInput: ' 执行模型设为@pku-corpus/execution-pinned', attachments: [], signal: undefined,
  });
  eq('7.10 the quick-task handler succeeds', result, { kind: 'success' });
  const forwarded = a.forwarded[0];
  eq('7.11 the forwarded quick-task line keeps token and directive',
    forwarded?.content?.[0]?.text, '/quicktask 执行模型设为@pku-corpus/execution-pinned');
  h.claim(a, forwarded, 1);
  hasLog(h, 'info', 'execution pinned to @pku-corpus/execution-pinned');
  eq('7.12 the quick-task commanded turn rides the embedded execution pin',
    a.selections.at(-1), EPIN);
  hasLog(h, 'info', '(execution)', 'mode:quick');
}

// ===========================================================================
console.log('\n--- 8. new policy: a composer pick no longer vetoes the post-command route ---');
// ===========================================================================
{
  const h = harness();
  const a = h.modelAgent('s8', { current: { ...COMPOSER } });
  // The commanded turn forces execution over the hand pick.
  h.claim(a, userText('/quicktask rename this'), 1);
  eq('8.1 the commanded turn forces execution over the composer pick', a.selections.at(-1), EXEC);
  await h.request(a, { ...EXEC }, 1, 1);
  // The latched mode keeps the role; the pick is handed back at MODE EXIT, not
  // after the first turn, and the next plain turn then routes by role.
  h.claim(a, userText('back to work'), 2);
  routeEq('8.1b the latched turn stays on execution (no mid-mode hand-back)', a.current, EXEC);
  eq('8.2 the mode exit hands the pick back',
    h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] })?.kind, 'success');
  eq('8.2b the remembered composer pick is the route again at exit', a.selections.at(-1), COMPOSER);
  hasLog(h, 'info', 'restored the hand-picked user-picked/composer-choice', 'after the quick mode');
  h.claim(a, userText('back to work'), 3);
  eq('8.3 the final plain-turn route is main, not the restored composer pick',
    a.selections.at(-1), MAIN);
  routeEq('8.4 the current route after the mode exit is the role route', a.current, MAIN);
  eq('8.5 the selection sequence is execution -> pick hand-back at exit -> main',
    modelsOf(a), [EXEC.model, COMPOSER.model, MAIN.model]);
  const report = await h.report();
  check('8.6 no message pin exists (the pick was never a directive)',
    !report.includes('Message model directives'), report.slice(0, 400));
  check('8.7 the report states composer selections do not lock the route',
    report.includes('Composer selections do not lock the top-level route'), report.slice(0, 400));
}

console.log(`\nTALLY: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
