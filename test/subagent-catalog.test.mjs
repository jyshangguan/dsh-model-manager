/**
 * DSH 0.2.x subagent-surface migration tests for @darkbear9494/dsh-model-manager.
 *
 * DSH removed the two APIs the child-routing engine originally read:
 *   - `ctx.subagents.listChildren` (removed in 0.2.1-rc.2, guide
 *     subagent-service-methods) — replaced by the durable `subagentCatalog`
 *     projection read through `ctx.sessionQuery.observeSession`, with the
 *     observation released via `[Symbol.dispose]`.
 *   - `agents.isOwnedBy` (removed in 0.2.1-rc.3, guide
 *     subagent-runtime-ownership) — replaced by the child's durable
 *     `session.header.parentSession` resolved through the live registry, with
 *     `subagent/start` runInfo naming `parentSessionId` directly.
 *
 * These suites pin, from the DSH 0.2.2-rc.5 side and from the 0.1.x side:
 * label-driven child routing end to end, the eager `subagent/start` warm-up,
 * observation disposal, the legacy fallbacks, the mixed host whose projection
 * is unregistered, the fully degraded host, and the lineage preference order.
 */
import { PLUGIN } from './paths.mjs';

const plugin = await import(PLUGIN);

let passed = 0;
let failed = 0;
const check = (name, ok, observed, expected) => {
  if (ok) { passed++; console.log(`PASS  ${name}`); }
  else {
    failed++;
    console.log(`FAIL  ${name}\n        observed: ${JSON.stringify(observed)}\n        expected: ${JSON.stringify(expected)}`);
  }
};
const eq = (name, observed, expected) => check(name, JSON.stringify(observed) === JSON.stringify(expected), observed, expected);

const PK = 'pku-corpus';
const MAIN = { provider: PK, model: 'main-tier' };
const PLAN = { provider: PK, model: 'planning-tier' };
const EXEC = { provider: PK, model: 'execution-tier' };
const VISION = { provider: PK, model: 'vision-tier' };
const DEFAULT_ROUTE = { provider: PK, model: 'session-default' };

const config = (strategy = {}) => ({
  roles: {
    main: { models: [MAIN] },
    planning: { models: [PLAN] },
    execution: { models: [EXEC] },
    vision: { models: [VISION] },
  },
  strategy: { mode: 'hybrid', ...strategy },
  // A test process must never reach the network.
  update: { enabled: false },
});

/** A 0.2.x-shaped agent with a recording `model` handle (see readimage tests). */
const modelAgent = (id, opts = {}) => {
  const agent = {
    id,
    options: { ...DEFAULT_ROUTE },
    status: 'running',
    session: {
      header: {},
      events: [],
      requestHeader: () => ({ config: agent.requestRoute ?? DEFAULT_ROUTE }),
    },
    selections: [],
    current: undefined,
    requestRoute: undefined,
  };
  agent.model = {
    current: () => agent.current ?? { ...agent.options },
    select: (selection) => {
      agent.selections.push({ ...selection });
      agent.current = { ...selection };
    },
  };
  Object.assign(agent, opts);
  return agent;
};

const userText = (text) => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
const routeKey = (route) => (route === undefined ? '(none)' : `${route.provider}/${route.model}`);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * One engine with a configurable DSH surface.
 *
 * @param raw - plugin config handed to `apply`
 * @param options.modern - `true` (default) serves the catalog through
 *   `sessionQuery.observeSession` and omits `subagents.listChildren`;
 *   `agents.isOwnedBy` is omitted unless `options.legacyOwnership`.
 * @param options.legacyOwnership - keep `agents.isOwnedBy` (for the 0.1.x and
 *   preference suites) and count its calls.
 * @param options.noProjection - `sessionQuery` is present but its observation
 *   carries no `subagentCatalog` value (mixed host).
 * @param options.noSessionQuery - omit `sessionQuery` entirely (0.1.x host).
 * @param options.legacyCatalog - additionally expose the removed
 *   `subagents.listChildren` service method.
 */
function harness(raw, options = {}) {
  const modern = options.modern !== false;
  const handlers = new Map();
  const registrations = [];
  const registered = new Map();
  const tools = [];
  const roster = [];
  const logs = [];
  const sections = [];
  // Catalog rows live in the world; every configured surface reads them.
  const catalogRows = [];
  const world = {
    observations: 0,
    disposed: 0,
    isOwnedByCalls: 0,
    listChildrenCalls: 0,
  };

  const observationOf = (sessionId) => {
    world.observations += 1;
    const values = {};
    if (!options.noProjection) {
      values.subagentCatalog = catalogRows
        .filter((row) => row.parentId === sessionId)
        .map(({ parentId: _parentId, ...entry }) => ({ ...entry }));
    }
    return {
      projections: { values },
      [Symbol.dispose]: () => { world.disposed += 1; },
    };
  };

  const services = {
    agents: {
      list: () => roster.slice(),
      get: (id) => roster.find((agent) => agent.id === id),
      ...(options.legacyOwnership
        ? {
          isOwnedBy: (childId, owner) => {
            world.isOwnedByCalls += 1;
            return catalogRows.some((row) => row.id === childId && row.parentId === owner.id);
          },
        }
        : {}),
    },
    // Absent on the 0.2.1-rc.2+ service; kept only for the fallback suites.
    ...(options.legacyCatalog
      ? {
        subagents: {
          listChildren: async (parentId) => {
            world.listChildrenCalls += 1;
            return catalogRows.filter((row) => row.parentId === parentId)
              .map(({ parentId: _parentId, ...entry }) => ({ ...entry }));
          },
        },
      }
      : {}),
    subagentModelSelection: { current: () => ({ enabled: false, allowedModels: [] }) },
    planMode: { get: (agent) => ({ active: agent.__plan === true }) },
    tools: { register: (tool) => tools.push(tool) },
    systemPrompt: { section: (section) => { sections.push(section); return () => {}; } },
    sessionProjections: {
      register: (definition) => { registered.set(definition.key, definition); return () => {}; },
      stateOf: (session, key) => {
        const definition = registered.get(key);
        if (definition === undefined) return undefined;
        let state = definition.init(session, 0);
        for (const event of Array.isArray(session?.events) ? session.events : []) {
          state = definition.apply(state, event);
        }
        return state;
      },
    },
  };
  if (modern && !options.noSessionQuery) {
    services.sessionQuery = { observeSession: async (sessionId) => observationOf(sessionId) };
  }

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

  const claim = (agent, message, turn = 1) =>
    handlers.get('agent/inbox/claimed')?.({ agent, message, turn });
  const preStep = (agent, messages, opts = {}) => handlers.get('agent/pre-step')(
    { agent, messages, turn: opts.turn ?? 1, step: opts.step ?? 1, signal: undefined },
    async () => ({ kind: 'enter', messages: [] }),
  );
  const request = (agent, resolved = DEFAULT_ROUTE, turn = 1, step = 1) =>
    handlers.get('agent/request')({ agent, turn, step, signal: undefined }, async () => resolved);
  const emit = (event, ...args) => handlers.get(event)?.(...args);
  const start = (child, parent, extra = {}) => emit('subagent/start', {
    id: child.id,
    runId: `run-${child.id}`,
    provider: PK,
    local: true,
    ...extra,
    // 0.2.1-rc.3+ runInfo names the parent; 0.1.x runInfo does not.
    ...(modern && !options.noRunInfo ? { parentSessionId: parent.id } : {}),
  });

  return {
    handlers, registrations, tools, logs, sections, roster, catalogRows, world,
    claim, preStep, request, emit, start,
    add: (agent) => { roster.push(agent); return agent; },
    tool: () => tools.find((candidate) => candidate.name === 'model_manager'),
  };
}

// ===========================================================================
console.log('--- A. the 0.2.2-rc.5 surface: catalog projection + header lineage ---');
// ===========================================================================
{
  // Exactly what the removed APIs left behind: no `subagents.listChildren`, no
  // `agents.isOwnedBy`. The child's parent is named by its durable header and
  // by the subagent/start runInfo; the label comes from the projection.
  const h = harness(config());
  const parent = h.add(modelAgent('a-parent'));
  const child = h.add(modelAgent('a-child', {
    session: { header: { origin: 'subagent', parentSession: 'a-parent' }, events: [], requestHeader: () => ({ config: DEFAULT_ROUTE }) },
  }));
  h.catalogRows.push({ id: 'a-child', parentId: 'a-parent', label: 'plan: design the verification plan', mode: 'one-shot', createdAt: 1 });

  h.start(child, parent);
  await flush(); await flush(); await flush();

  eq('A1  the eager start warms the catalog and routes planning by label',
    child.selections.at(-1), PLAN);
  eq('A2  the child\'s current route is the planning tier', child.model.current(), PLAN);

  // A vision-labelled child through the same surface.
  const visionChild = h.add(modelAgent('a-vision', {
    session: { header: { origin: 'subagent', parentSession: 'a-parent' }, events: [], requestHeader: () => ({ config: DEFAULT_ROUTE }) },
  }));
  h.catalogRows.push({ id: 'a-vision', parentId: 'a-parent', label: 'vision: inspect the mockup', mode: 'one-shot', createdAt: 2 });
  h.start(visionChild, parent);
  await flush(); await flush(); await flush();
  eq('A3  a vision-labelled child routes vision by label', visionChild.model.current(), VISION);

  // A claimed message on a warmed child keeps the label-driven role.
  h.claim(child, userText('continue the plan'), 2);
  eq('A4  a warmed child keeps its planning route at the claim boundary', child.model.current(), PLAN);

  eq('A5  every Session observation was disposed', h.world.disposed, h.world.observations);
  check('A6  at least one observation was actually opened', h.world.observations > 0, h.world.observations);
  eq('A7  no legacy service method was called', [h.world.listChildrenCalls, h.world.isOwnedByCalls], [0, 0]);
}

// ===========================================================================
console.log('\n--- B. the eager start works without runInfo (header lineage only) ---');
// ===========================================================================
{
  // The runInfo shape is feature-detected: an old-style payload without
  // parentSessionId still resolves the parent from the child's header.
  const h = harness(config(), { noRunInfo: true });
  const parent = h.add(modelAgent('b-parent'));
  const child = h.add(modelAgent('b-child', {
    session: { header: { origin: 'subagent', parentSession: 'b-parent' }, events: [], requestHeader: () => ({ config: DEFAULT_ROUTE }) },
  }));
  h.catalogRows.push({ id: 'b-child', parentId: 'b-parent', label: 'plan: analyse the options', mode: 'one-shot', createdAt: 1 });

  h.start(child, parent);
  await flush(); await flush(); await flush();
  eq('B1  the header alone resolves the parent and routes planning', child.model.current(), PLAN);
}

// ===========================================================================
console.log('\n--- C. the 0.1.x fallback: listChildren + isOwnedBy, no header ---');
// ===========================================================================
{
  // The removed APIs are exactly what 0.1.x hosts still expose; the child has
  // no parentSession header, so lineage falls back to the ownership registry.
  const h = harness(config(), { noSessionQuery: true, legacyCatalog: true, legacyOwnership: true });
  const parent = h.add(modelAgent('c-parent'));
  const child = h.add(modelAgent('c-child', {
    session: { header: { origin: 'subagent' }, events: [], requestHeader: () => ({ config: DEFAULT_ROUTE }) },
  }));
  h.catalogRows.push({ id: 'c-child', parentId: 'c-parent', label: 'plan: draft the spec', mode: 'one-shot', createdAt: 1 });

  h.start(child, parent);
  await flush(); await flush(); await flush();
  eq('C1  the legacy ownership scan routes planning by label', child.model.current(), PLAN);
  check('C2  the legacy service method served the catalog', h.world.listChildrenCalls > 0, h.world.listChildrenCalls);
  check('C3  the legacy ownership scan resolved lineage', h.world.isOwnedByCalls > 0, h.world.isOwnedByCalls);
}

// ===========================================================================
console.log('\n--- D. a mixed host: sessionQuery present, projection unregistered ---');
// ===========================================================================
{
  // The observation carries no subagentCatalog value; the legacy service
  // method is the remaining candidate rather than an empty result.
  const h = harness(config(), { noProjection: true, legacyCatalog: true, legacyOwnership: true });
  const parent = h.add(modelAgent('d-parent'));
  const child = h.add(modelAgent('d-child', {
    session: { header: { origin: 'subagent', parentSession: 'd-parent' }, events: [], requestHeader: () => ({ config: DEFAULT_ROUTE }) },
  }));
  h.catalogRows.push({ id: 'd-child', parentId: 'd-parent', label: 'vision: read the chart', mode: 'one-shot', createdAt: 1 });

  h.start(child, parent);
  await flush(); await flush(); await flush();
  eq('D1  a missing projection falls through to the legacy catalog', child.model.current(), VISION);
  check('D2  the fallback service was consulted', h.world.listChildrenCalls > 0, h.world.listChildrenCalls);
}

// ===========================================================================
console.log('\n--- E. the fully degraded host: neither surface available ---');
// ===========================================================================
{
  // No sessionQuery, no listChildren (0.2.1-rc.2 removed it), no isOwnedBy:
  // nothing may throw, and the child rides its inherited route as execution
  // classification is impossible — the documented degradation, now asserted.
  const h = harness(config(), { noSessionQuery: true });
  const parent = h.add(modelAgent('e-parent'));
  const child = h.add(modelAgent('e-child', {
    session: { header: { origin: 'subagent' }, events: [], requestHeader: () => ({ config: DEFAULT_ROUTE }) },
  }));
  h.catalogRows.push({ id: 'e-child', parentId: 'e-parent', label: 'plan: never read', mode: 'one-shot', createdAt: 1 });

  let threw = undefined;
  try { h.start(child, parent); } catch (error) { threw = error; }
  await flush(); await flush(); await flush();
  check('E1  the start handler never throws without a catalog surface', threw === undefined, threw?.message, 'no throw');

  const out = await h.request(child, { ...DEFAULT_ROUTE }, 1, 1);
  check('E2  the child rides its inherited route (degraded, no crash)',
    routeKey(out) === routeKey(DEFAULT_ROUTE), routeKey(out), routeKey(DEFAULT_ROUTE));
}

// ===========================================================================
console.log('\n--- F. lineage preference: the header beats the ownership registry ---');
// ===========================================================================
{
  // Both surfaces exist; the durable header is the authoritative parent, so
  // the (removed-on-0.2.x) registry method must never be reached.
  const h = harness(config(), { legacyCatalog: true, legacyOwnership: true });
  const parent = h.add(modelAgent('f-parent'));
  const child = h.add(modelAgent('f-child', {
    session: { header: { origin: 'subagent', parentSession: 'f-parent' }, events: [], requestHeader: () => ({ config: DEFAULT_ROUTE }) },
  }));
  h.catalogRows.push({ id: 'f-child', parentId: 'f-parent', label: 'plan: own the header path', mode: 'one-shot', createdAt: 1 });

  h.start(child, parent);
  await flush(); await flush(); await flush();
  eq('F1  routing works with both surfaces present', child.model.current(), PLAN);
  eq('F2  the ownership registry was never consulted', h.world.isOwnedByCalls, 0);
}

// ===========================================================================
console.log('\n--- G. the projection observation is released on a throwing read ---');
// ===========================================================================
{
  // A rejecting observeSession must not break the fallback: the handler stays
  // silent and the legacy service method still serves the label.
  const handlers = new Map();
  const tools = [];
  const roster = [];
  const ctx = {
    logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
    get: (name) => {
      if (name === 'sessionQuery') return { observeSession: async () => { throw new Error('observe boom'); } };
      if (name === 'subagents') return { listChildren: async (parentId) => (parentId === 'g-parent'
        ? [{ id: 'g-child', label: 'plan: survive the rejection', mode: 'one-shot', createdAt: 1 }]
        : []) };
      if (name === 'agents') return {
        list: () => roster,
        get: (id) => roster.find((agent) => agent.id === id),
      };
      if (name === 'planMode') return { get: () => ({ active: false }) };
      if (name === 'tools') return { register: (tool) => tools.push(tool) };
      if (name === 'systemPrompt') return { section: () => () => {} };
      return undefined;
    },
    on: (event, handler) => { handlers.set(event, handler); },
    inject: (deps, cb) => { cb(ctx); },
    effect: (fn) => { fn(); },
  };
  plugin.apply(ctx, config());
  const parent = { id: 'g-parent', options: { ...DEFAULT_ROUTE }, status: 'running',
    session: { header: {}, events: [], requestHeader: () => ({ config: DEFAULT_ROUTE }) } };
  const child = { id: 'g-child', options: { ...DEFAULT_ROUTE }, status: 'running',
    session: { header: { origin: 'subagent', parentSession: 'g-parent' }, events: [], requestHeader: () => ({ config: DEFAULT_ROUTE }) },
    selections: [], current: undefined };
  child.model = {
    current: () => child.current ?? { ...child.options },
    select: (selection) => { child.selections.push({ ...selection }); child.current = { ...selection }; },
  };
  roster.push(parent, child);

  let threw = undefined;
  try { handlers.get('subagent/start')?.({ id: 'g-child', runId: 'r', provider: PK, local: true, parentSessionId: 'g-parent' }); }
  catch (error) { threw = error; }
  await flush(); await flush(); await flush();
  check('G1  a rejecting observeSession never throws out of the handler', threw === undefined, threw?.message, 'no throw');
  eq('G2  the legacy service method still serves the label', child.selections.at(-1), PLAN);
}

console.log(`\nTALLY: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
