/**
 * Quick/Hard sticky mode suite for @darkbear9494/dsh-model-manager (0.10.0).
 *
 * The feature under test: `/quicktask` and `/hardtask` stop being one-turn
 * commands and become sticky session MODES. The first gesture LATCHES a
 * per-session mode — this turn and every later top-level turn routes on the
 * command's role (execution / planning) until the mode is turned off: by the
 * composer mode button (which drives the same command handler through
 * `commands.execute`), by `/<name> off`, or by switching to the other mode.
 * `/readimage` stays one-turn: it owns its own turn and the mode latches
 * behind it.
 *
 * Halves pinned here:
 *
 *   - the pure helper: `commandArgumentAfter` (the `off` grammar — only the
 *     bare word on the gesture's own line counts);
 *   - the HANDLER grammar: bare latches without forwarding, `off` exits
 *     (even with the manager disabled), text latches AND forwards, and the
 *     old refusals still guard latching;
 *   - the STICKY override: the claim seam latches and routes; later plain
 *     turns KEEP the mode role (the whole point); `/name off` at the claim
 *     seam exits; pre-step holds the mode for later steps of a turn; the
 *     request path records role + trigger `mode:quick`/`mode:hard`;
 *   - the RESTORE lifecycle: a remembered composer pick is handed back at
 *     MODE exit (not per turn), newest pick wins, nothing restores without a
 *     memory, and consecutive mode turns never churn the selection;
 *   - PRECEDENCE: the mode outranks plan mode and planning skills while
 *     latched; `/readimage` still wins its own turn and the mode resumes;
 *     a message pin applies again once the mode is off;
 *   - DURABILITY: every change appends a `model-manager/mode` event, the
 *     `modelManagerMode` projection folds it, and a restarted engine
 *     re-latches the mode from the folded log (with no restore memory); a
 *     reentrant append queues and flushes at the pre-step boundary;
 *   - the SURFACE: report block, routes line, cheat sheet, registration log,
 *     and the `agent/disposed` cleanup.
 *
 * Run: node test/mode-command.test.mjs   (or: npm test)
 */
import { PLUGIN } from './paths.mjs';

const plugin = await import(PLUGIN);
const { readConfig, commandArgumentAfter, commandGestureInMessages } = plugin;

// ---------------------------------------------------------------------------
// assertion machinery
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok && detail !== undefined) console.log(`        ${detail}`);
  ok ? passed++ : failed++;
};
const eq = (label, got, want) =>
  check(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const routeEq = (label, got, want) =>
  check(label, got?.provider === want.provider && got?.model === want.model,
    `${got?.provider}/${got?.model}`, `${want.provider}/${want.model}`);
const throws = (fn) => {
  try { fn(); return false; } catch { return true; }
};

// ---------------------------------------------------------------------------
// mock world (mirrors quicktask.test.mjs; sessions also carry append())
// ---------------------------------------------------------------------------
const PK = 'pku-corpus';
const MAIN = { provider: PK, model: 'main-tier' };
const PLAN = { provider: PK, model: 'planning-tier' };
const EXEC = { provider: PK, model: 'execution-tier' };
const VISION = { provider: PK, model: 'vision-tier' };
const DEFAULT_ROUTE = { provider: PK, model: 'session-default' };
const COMPOSER = { provider: 'user-picked', model: 'composer-choice' };

const config = (strategy = {}, roles = {}) => ({
  roles: {
    main: { models: [MAIN] },
    planning: { models: [PLAN] },
    execution: { models: [EXEC] },
    vision: { models: [VISION] },
    ...roles,
  },
  strategy: { mode: 'hybrid', ...strategy },
  update: { enabled: false },
});

const userText = (text) => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] });

/**
 * A DSH 0.2.x agent whose session also records `append()` calls — the durable
 * `model-manager/mode` events land there. `appendBehavior` replaces the
 * default recorder to simulate a reentrant host refusal.
 */
const modelAgent = (id, opts = {}) => {
  const agent = {
    id,
    options: { ...DEFAULT_ROUTE },
    status: 'running',
    session: {
      header: {},
      events: [],
      requestHeader: () => ({ config: agent.requestRoute ?? DEFAULT_ROUTE }),
      append: (type, data) => { agent.session.events.push({ type, data }); },
    },
    inbox: { nextStep: [], nextTurn: [] },
    selections: [],
    forwarded: [],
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
  agent.followup = (message) => { agent.forwarded.push(message); };
  Object.assign(agent, opts);
  return agent;
};

/** A 0.1.x agent: no selection surface, so routing stays in the request. */
const requestAgent = (id, opts = {}) => ({
  id,
  options: { ...DEFAULT_ROUTE },
  status: 'running',
  session: {
    header: {},
    events: [],
    append: (type, data) => { },
  },
  ...opts,
});

function harness(raw, options = {}) {
  const handlers = new Map();
  const registrations = [];
  const registered = new Map();
  const tools = [];
  const roster = [];
  const childRows = [];
  const logs = [];
  const commands = [];
  const sections = [];
  const services = {
    agents: {
      list: () => roster.slice(),
      get: (id) => roster.find((agent) => agent.id === id),
      isOwnedBy: (childId, owner) => childRows.some((row) => row.id === childId && row.parentId === owner.id),
    },
    subagents: { listChildren: async (parentId) => childRows.filter((row) => row.parentId === parentId) },
    subagentModelSelection: { current: () => ({ enabled: false, allowedModels: [] }) },
    planMode: { get: (agent) => ({ active: agent.__plan === true }) },
    tools: { register: (tool) => tools.push(tool) },
    systemPrompt: { section: (section) => { sections.push(section); return () => {}; } },
  };
  if (options.commands !== false) {
    services.commands = {
      register: (definition) => {
        const entry = { definition, disposed: false };
        commands.push(entry);
        return () => { entry.disposed = true; };
      },
    };
  }
  services.sessionProjections = {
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

  const claim = (agent, message, turn = 1) =>
    handlers.get('agent/inbox/claimed')?.({ agent, message, turn });
  const preStep = async (agent, messages, opts = {}) => handlers.get('agent/pre-step')(
    { agent, messages, turn: opts.turn ?? 1, step: opts.step ?? 1, signal: undefined },
    async () => opts.decision ?? { kind: 'enter', messages: [] },
  );
  const request = async (agent, resolved = DEFAULT_ROUTE, turn = 1, step = 1) =>
    await handlers.get('agent/request')({ agent, turn, step, signal: undefined }, async () => resolved);
  const emit = (event, ...args) => handlers.get(event)?.(...args);
  /** The mode events the session's log accumulated. */
  const modeEvents = (agent) => (agent.session.events ?? [])
    .filter((event) => event.type === 'model-manager/mode')
    .map((event) => event.data?.mode);

  return {
    handlers, registrations, registered, tools, logs, roster, childRows, commands, sections,
    claim, preStep, request, emit, modeEvents,
    add: (agent) => { roster.push(agent); return agent; },
    tool: () => tools.find((candidate) => candidate.name === 'model_manager'),
    command: (name) => commands.find((entry) => entry.definition.name === name && !entry.disposed)?.definition,
    cheatSheet: () => sections.find((section) => section.name === 'model-manager')?.text?.() ?? '',
  };
}

// ===========================================================================
console.log('--- A. the `off` grammar (commandArgumentAfter, pure) ---');
// ===========================================================================
{
  eq('A1  a bare /quicktask has no argument',
    commandArgumentAfter([userText('/quicktask')], 'quicktask'), undefined);
  eq('A2  /quicktask off reads the argument',
    commandArgumentAfter([userText('/quicktask off')], 'quicktask'), 'off');
  eq('A3  the argument is lowercased',
    commandArgumentAfter([userText('/quicktask OFF')], 'quicktask'), 'off');
  eq('A4  trailing spaces still trim',
    commandArgumentAfter([userText('/quicktask   off  ')], 'quicktask'), 'off');
  eq('A5  more than the word off is a message, not an exit',
    commandArgumentAfter([userText('/quicktask off now')], 'quicktask'), 'off now');
  eq('A6  "off" later in the sentence is not the argument',
    commandArgumentAfter([userText('/quicktask turn it off tomorrow')], 'quicktask'), 'turn it off tomorrow');
  eq('A7  only the gesture\'s own line counts',
    commandArgumentAfter([userText('/quicktask\noff')], 'quicktask'), undefined);
  eq('A8  the argument after the first of two gestures wins',
    commandArgumentAfter([userText('/quicktask on /quicktask off')], 'quicktask'), 'on /quicktask off');
  eq('A9  a gesture inside a sentence still yields its remainder',
    commandArgumentAfter([userText('please /quicktask do it')], 'quicktask'), 'do it');
  eq('A10 a renamed command reads its own argument',
    commandArgumentAfter([userText('/fast off')], 'fast'), 'off');
  eq('A11 no gesture means no argument',
    commandArgumentAfter([userText('/hardtask off')], 'quicktask'), undefined);
  eq('A12 an empty name never matches',
    commandArgumentAfter([userText('/quicktask off')], ''), undefined);
  eq('A13 a non-string name never matches',
    [commandArgumentAfter([userText('/quicktask off')], undefined),
      commandArgumentAfter([userText('/quicktask off')], 42)], [undefined, undefined]);
  eq('A14 hostile shapes are inert, never a throw',
    [commandArgumentAfter(null, 'quicktask'), commandArgumentAfter(undefined, 'quicktask'),
      commandArgumentAfter('x', 'quicktask'),
      commandArgumentAfter([null, 7, { source: null }], 'quicktask'),
      commandArgumentAfter([{ source: { kind: 'user' }, content: [null, { type: 'text' }] }], 'quicktask')],
    [undefined, undefined, undefined, undefined, undefined]);
  eq('A15 non-user sources cannot forge an argument',
    commandArgumentAfter([{ source: { kind: 'model' }, content: [{ type: 'text', text: '/quicktask off' }] }], 'quicktask'),
    undefined);
}

// ===========================================================================
console.log('\n--- B. the handler grammar: latch, exit, forward ---');
// ===========================================================================
{
  const h = harness(config());
  const quick = h.command('quicktask');
  const hard = h.command('hardtask');
  const agent = h.add(modelAgent('session-b'));

  check('B1  both mode commands are registered',
    quick !== undefined && hard !== undefined);
  eq('B2  a bare /quicktask latches without forwarding',
    quick.handler({ agent, rawInput: '' }), { kind: 'success' });
  eq('B3  nothing was forwarded for the bare latch',
    agent.forwarded.length, 0);
  eq('B4  the latch appended one mode event',
    h.modeEvents(agent), ['quick']);
  check('B5  the latch is logged',
    h.logs.some(([level, message]) => level === 'info' && message.includes('latched the quick mode')), 'no latch log');

  // The latched mode routes a later plain turn.
  h.claim(agent, userText('just a plain question'), 2);
  await h.preStep(agent, [userText('just a plain question')], { turn: 2 });
  routeEq('B6  a plain turn after the bare latch routes execution',
    agent.current, EXEC);

  eq('B7  /quicktask off exits the mode',
    quick.handler({ agent, rawInput: 'off' }), { kind: 'success' });
  eq('B8  the exit appended a null event',
    h.modeEvents(agent), ['quick', null]);
  eq('B9  the exit forwarded nothing',
    agent.forwarded.length, 0);
  h.claim(agent, userText('plain again'), 3);
  await h.preStep(agent, [userText('plain again')], { turn: 3 });
  routeEq('B10 a plain turn after the exit routes main',
    agent.current, MAIN);

  eq('B11 /quicktask off with no mode on is still success',
    quick.handler({ agent, rawInput: 'off' }), { kind: 'success' });

  eq('B12 /hardtask with text latches AND forwards',
    hard.handler({ agent, rawInput: ' analyse the design' }), { kind: 'success' });
  check('B13 the forwarded line carries the token',
    agent.forwarded.at(-1)?.content?.[0]?.text === '/hardtask analyse the design',
    agent.forwarded.at(-1)?.content?.[0]?.text);
  eq('B14 the switch appended the hard event',
    h.modeEvents(agent), ['quick', null, 'hard']);
  routeEq('B15 a plain turn routes planning under the hard mode',
    (h.claim(agent, userText('plain'), 4), await h.preStep(agent, [userText('plain')], { turn: 4 }), agent.current), PLAN);

  // Case and whitespace variants of off.
  const agent2 = h.add(modelAgent('session-b2'));
  hard.handler({ agent: agent2, rawInput: '  OFF ' });
  eq('B16 a case/whitespace "off" is recognised (a no-op appends nothing)',
    h.modeEvents(agent2), []);
  eq('B17 whitespace-only rawInput latches (no usage error)',
    quick.handler({ agent: agent2, rawInput: '   ' }), { kind: 'success' });
  eq('B18 a non-string rawInput latches',
    quick.handler({ agent: agent2, rawInput: undefined }), { kind: 'success' });
  eq('B19 the latches are recorded (re-latching the same mode appends nothing)',
    h.modeEvents(agent2), ['quick']);

  // The old refusals still guard LATCHING.
  {
    const rawD = { ...config(), enabled: false };
    const hD = harness(rawD);
    eq('B20 a disabled manager refuses to latch',
      hD.command('quicktask').handler({ agent: hD.add(modelAgent('session-b20')), rawInput: '' }),
      { kind: 'error', text: '/quicktask: the model manager is disabled, so the execution route cannot be selected' });
  }
  const agent4 = h.add(modelAgent('session-b4', { __plan: false }));
  // advisory
  {
    const hA = harness(config({ mode: 'advisory' }));
    const qA = hA.command('quicktask');
    eq('B21 an advisory manager refuses to latch',
      qA.handler({ agent: hA.add(modelAgent('session-b21')), rawInput: '' }),
      { kind: 'error', text: '/quicktask: the manager is advisory (observe-only), so it cannot switch this message to the execution model' });
  }
  {
    const hE = harness(config({}, { execution: { models: [] } }));
    const qE = hE.command('quicktask');
    eq('B22 an empty execution role refuses to latch',
      qE.handler({ agent: hE.add(modelAgent('session-b22')), rawInput: 'go' }),
      { kind: 'error', text: '/quicktask: no execution model is configured — set roles.execution.models to the model simple tasks should run on' });
  }
  eq('B23 attachments are still refused on a text-only mode command',
    quick.handler({ agent: agent4, rawInput: '', attachments: [{ type: 'image' }] }),
    { kind: 'error', text: '/quicktask: this command is text only — images belong to the read-image command' });
  eq('B24 an aborted invocation is refused',
    quick.handler({ agent: agent4, rawInput: 'go', signal: { aborted: true } }),
    { kind: 'error', text: '/quicktask: cancelled before the message was forwarded' });
  eq('B25 an agent without followup is refused',
    quick.handler({ agent: { id: 'x' }, rawInput: 'go' }),
    { kind: 'error', text: '/quicktask: this composition exposes no agent inbox to forward the message to' });

  // `off` works even where latching is refused.
  {
    const raw = config();
    const hD = harness(raw);
    const qD = hD.command('quicktask');
    const aD = hD.add(modelAgent('session-bd'));
    qD.handler({ agent: aD, rawInput: '' });
    raw.enabled = false;
    eq('B26 off succeeds with the manager disabled',
      qD.handler({ agent: aD, rawInput: 'off' }), { kind: 'success' });
    eq('B27 the exit event still landed',
      hD.modeEvents(aD), ['quick', null]);
    raw.enabled = true;
  }
}

// ===========================================================================
console.log('\n--- C. sticky routing at the seams ---');
// ===========================================================================
{
  const h = harness(config());
  const agent = h.add(modelAgent('session-c'));

  // A plain-text gesture (the no-commands-service fallback) latches at the
  // claim seam and routes the very same turn.
  h.claim(agent, userText('/quicktask summarise this file'), 1);
  await h.preStep(agent, [userText('/quicktask summarise this file')], { turn: 1 });
  routeEq('C1  the gesture turn routes execution', agent.current, EXEC);
  eq('C2  the claim seam appended the mode event', h.modeEvents(agent), ['quick']);

  // THE core change: later plain turns keep the mode.
  h.claim(agent, userText('another question'), 2);
  await h.preStep(agent, [userText('another question')], { turn: 2 });
  routeEq('C3  the next plain turn STAYS on execution', agent.current, EXEC);
  h.claim(agent, userText('and another'), 3);
  await h.preStep(agent, [userText('and another')], { turn: 3 });
  routeEq('C4  the turn after that stays too', agent.current, EXEC);

  // A mid-turn steering message does not disturb the mode.
  await h.preStep(agent, [userText('steering without a gesture')], { turn: 3, step: 2 });
  routeEq('C5  later steps of the same turn stay on execution', agent.current, EXEC);

  // The request path records the mode role and trigger.
  const decision = await h.request(agent, EXEC, 3, 2);
  routeEq('C6  the request resolves on the execution route', decision, EXEC);
  const usageRow = h.report && undefined; // placeholder: rows asserted via logs below
  check('C7  the selection log names the mode trigger',
    h.logs.some(([level, message]) => level === 'info'
      && message.includes('(execution)') && message.includes('mode:quick')), 'no mode trigger log');

  // A plain-text `/quicktask off` at the claim seam exits.
  h.claim(agent, userText('/quicktask off'), 4);
  await h.preStep(agent, [userText('/quicktask off')], { turn: 4 });
  routeEq('C8  the off turn routes main again', agent.current, MAIN);
  eq('C9  the off gesture appended the exit event', h.modeEvents(agent), ['quick', null]);

  // Switching modes replaces.
  h.claim(agent, userText('/hardtask deep analysis'), 5);
  h.claim(agent, userText('/quicktask quick one'), 6);
  await h.preStep(agent, [userText('/quicktask quick one')], { turn: 6 });
  routeEq('C10 the later mode wins after a switch', agent.current, EXEC);
  eq('C11 the events show the switch, not a stack',
    h.modeEvents(agent), ['quick', null, 'hard', 'quick']);

  // The mode is not entered with an empty role (never-bind).
  {
    const hE = harness(config({}, { planning: { models: [] } }));
    const aE = hE.add(modelAgent('session-ce'));
    hE.claim(aE, userText('/hardtask try this'), 1);
    eq('C12 an empty planning role refuses the mode at the claim seam',
      hE.modeEvents(aE), []);
    check('C13 the refusal warns with the configure hint',
      hE.logs.some(([level, message]) => level === 'warn' && message.includes('/hardtask')
        && message.includes('no planning model is configured')), 'no warning');
    routeEq('C14 the turn routes main (inert, not half-alive)',
      (hE.preStep(aE, [userText('/hardtask try this')], { turn: 1 }), aE.current), MAIN);
  }

  // A mode whose role empties AFTER latching is dormant, then resumes.
  {
    const raw = config();
    const hD = harness(raw);
    const aD = hD.add(modelAgent('session-cd'));
    hD.claim(aD, userText('/hardtask work'), 1);
    hD.preStep(aD, [userText('/hardtask work')], { turn: 1 });
    routeEq('C15 the mode routes before the role empties', aD.current, PLAN);
    raw.roles.execution.models = [];
    raw.roles.planning.models = [];
    hD.emit('loader/volatile-update');
    hD.claim(aD, userText('plain'), 2);
    hD.preStep(aD, [userText('plain')], { turn: 2 });
    routeEq('C16 an emptied role makes the mode dormant (main applies)', aD.current, MAIN);
    check('C17 the mode stays latched while dormant',
      hD.modeEvents(aD).at(-1) === 'hard', hD.modeEvents(aD).join(','));
    raw.roles.planning.models = [PLAN];
    hD.emit('loader/volatile-update');
    hD.claim(aD, userText('plain again'), 3);
    hD.preStep(aD, [userText('plain again')], { turn: 3 });
    routeEq('C18 refilling the role resumes the mode', aD.current, PLAN);
  }

  // A disabled command name makes the mode inert.
  {
    const raw = config();
    const hN = harness(raw);
    const aN = hN.add(modelAgent('session-cn'));
    hN.claim(aN, userText('/quicktask x'), 1);
    routeEq('C19 the mode routes while named', (hN.preStep(aN, [userText('/quicktask x')], { turn: 1 }), aN.current), EXEC);
    raw.strategy.quickTaskCommand = '';
    hN.emit('loader/volatile-update');
    hN.claim(aN, userText('plain'), 2);
    hN.preStep(aN, [userText('plain')], { turn: 2 });
    routeEq('C20 an emptied command name makes the mode inert', aN.current, MAIN);
  }
}

// ===========================================================================
console.log('\n--- D. the restore lifecycle ---');
// ===========================================================================
{
  // A composer pick before the latch is handed back at MODE exit.
  const h = harness(config());
  const agent = h.add(modelAgent('session-d', { current: { ...COMPOSER }, requestRoute: { ...COMPOSER } }));
  h.claim(agent, userText('/quicktask go'), 1);
  await h.preStep(agent, [userText('/quicktask go')], { turn: 1 });
  routeEq('D1  the mode routes over the composer pick', agent.current, EXEC);
  h.claim(agent, userText('more'), 2);
  await h.preStep(agent, [userText('more')], { turn: 2 });
  routeEq('D2  consecutive mode turns do NOT hand the pick back', agent.current, EXEC);
  check('D3  no restore log fired between mode turns',
    !h.logs.some(([level, message]) => level === 'info' && message.includes('restored the hand-picked')),
    'a restore fired mid-mode');
  h.claim(agent, userText('/quicktask off'), 3);
  await h.preStep(agent, [userText('/quicktask off')], { turn: 3 });
  eq('D4  the exit restored the pick, then routed main over it',
    agent.selections.map((selection) => selection.model).slice(-2), ['composer-choice', 'main-tier']);
  check('D5  the restore log names the mode, not a turn',
    h.logs.some(([level, message]) => level === 'info'
      && message.includes('restored the hand-picked user-picked/composer-choice')
      && message.includes('after the quick mode')), 'no mode-exit restore log');

  // A newer pick during the mode wins at exit.
  const agent2 = h.add(modelAgent('session-d2', { options: { ...DEFAULT_ROUTE } }));
  h.claim(agent2, userText('/quicktask go'), 1);
  await h.preStep(agent2, [userText('/quicktask go')], { turn: 1 });
  routeEq('D6  the mode routes a default-driven session', agent2.current, EXEC);
  agent2.current = { provider: 'user-picked', model: 'newer-choice' };
  agent2.requestRoute = { provider: 'user-picked', model: 'newer-choice' };
  h.claim(agent2, userText('plain'), 2);
  await h.preStep(agent2, [userText('plain')], { turn: 2 });
  h.claim(agent2, userText('/quicktask off'), 3);
  await h.preStep(agent2, [userText('/quicktask off')], { turn: 3 });
  check('D7  no stale restore fired for the newer pick',
    !agent2.selections.some((selection) => selection.model === 'composer-choice'),
    JSON.stringify(agent2.selections.map((selection) => selection.model)));

  // A default-driven session restores nothing.
  const agent3 = h.add(modelAgent('session-d3'));
  h.claim(agent3, userText('/quicktask go'), 1);
  h.claim(agent3, userText('/quicktask off'), 2);
  await h.preStep(agent3, [userText('/quicktask off')], { turn: 2 });
  const selections3 = agent3.selections.map((selection) => selection.model);
  eq('D8  a default-driven session selects only role routes',
    selections3, ['execution-tier', 'main-tier']);

  // The restore is skipped for an advisory or disabled manager.
  {
    const raw = config();
    const hA = harness(raw);
    const aA = hA.add(modelAgent('session-da', { options: { ...COMPOSER }, requestRoute: { ...COMPOSER } }));
    hA.claim(aA, userText('/quicktask go'), 1);
    raw.strategy.mode = 'advisory';
    hA.emit('loader/volatile-update');
    hA.claim(aA, userText('/quicktask off'), 2);
    routeEq('D9  an advisory manager skips the restore (the pick stands)',
      aA.current, EXEC);
  }
}

// ===========================================================================
console.log('\n--- E. precedence ---');
// ===========================================================================
{
  // The mode outranks plan mode while latched; plan mode resumes after.
  const h = harness(config());
  const agent = h.add(modelAgent('session-e', { __plan: true }));
  h.claim(agent, userText('/quicktask go'), 1);
  await h.preStep(agent, [userText('/quicktask go')], { turn: 1 });
  routeEq('E1  the quick mode outranks plan mode', agent.current, EXEC);
  h.claim(agent, userText('plain'), 2);
  await h.preStep(agent, [userText('plain')], { turn: 2 });
  routeEq('E2  plan mode does not reclaim the session while latched', agent.current, EXEC);
  h.claim(agent, userText('/quicktask off'), 3);
  await h.preStep(agent, [userText('/quicktask off')], { turn: 3 });
  h.claim(agent, userText('plain'), 4);
  await h.preStep(agent, [userText('plain')], { turn: 4 });
  routeEq('E3  plan mode routes again once the mode is off', agent.current, PLAN);

  // The mode outranks a planning skill the same way.
  const agent2 = h.add(modelAgent('session-e2'));
  await h.preStep(agent2, [userText('/grilling stress-test me')], { turn: 1, decision: { kind: 'enter', messages: [] } });
  h.claim(agent2, userText('/quicktask go'), 2);
  await h.preStep(agent2, [userText('/quicktask go')], { turn: 2 });
  routeEq('E4  the quick mode outranks a planning skill', agent2.current, EXEC);

  // /readimage keeps its turn; the mode latches behind it.
  const agent3 = h.add(modelAgent('session-e3'));
  h.claim(agent3, userText('/quicktask go'), 1);
  h.claim(agent3, userText('/readimage what is this'), 2);
  await h.preStep(agent3, [userText('/readimage what is this')], { turn: 2 });
  routeEq('E5  the readimage turn routes vision over the mode', agent3.current, VISION);
  h.claim(agent3, userText('plain'), 3);
  await h.preStep(agent3, [userText('plain')], { turn: 3 });
  routeEq('E6  the mode resumes after the readimage turn', agent3.current, EXEC);
  eq('E7  the readimage turn left the mode latched',
    h.modeEvents(agent3), ['quick']);

  // A message carrying BOTH tokens: readimage owns the turn, hard latches.
  const agent4 = h.add(modelAgent('session-e4'));
  h.claim(agent4, userText('/readimage see this /hardtask and analyse it'), 1);
  await h.preStep(agent4, [userText('/readimage see this /hardtask and analyse it')], { turn: 1 });
  routeEq('E8  readimage wins the shared message\'s turn', agent4.current, VISION);
  h.claim(agent4, userText('plain'), 2);
  await h.preStep(agent4, [userText('plain')], { turn: 2 });
  routeEq('E9  the hard mode latched behind the readimage turn', agent4.current, PLAN);

  // A message pin applies again once the mode is off.
  const raw = config();
  const hP = harness(raw);
  const agent5 = hP.add(modelAgent('session-e5'));
  await hP.preStep(agent5, [userText('Use @planning-tier as the main model')], { turn: 1 });
  hP.claim(agent5, userText('/quicktask go'), 2);
  hP.preStep(agent5, [userText('/quicktask go')], { turn: 2 });
  routeEq('E10 the forced mode turn routes execution over a planning pin',
    agent5.current, EXEC);
  hP.claim(agent5, userText('/quicktask off'), 3);
  hP.preStep(agent5, [userText('/quicktask off')], { turn: 3 });
  hP.claim(agent5, userText('plain'), 4);
  hP.preStep(agent5, [userText('plain')], { turn: 4 });
  routeEq('E11 the pin routes planning again after the mode ends', agent5.current, PLAN);
}

// ===========================================================================
console.log('\n--- F. durability and the re-latch ---');
// ===========================================================================
{
  const h = harness(config());
  const agent = h.add(modelAgent('session-f'));

  // Reentrant appends queue and flush at the pre-step boundary.
  let appendAttempts = 0;
  const originalAppend = agent.session.append;
  agent.session.append = (type, data) => {
    appendAttempts += 1;
    if (appendAttempts === 1) throw new Error('reentrant append refused');
    originalAppend(type, data);
  };
  h.claim(agent, userText('/quicktask go'), 1);
  eq('F1  the refused append left no event yet',
    h.modeEvents(agent), []);
  await h.preStep(agent, [userText('/quicktask go')], { turn: 1 });
  routeEq('F2  the queued event did not block routing', agent.current, EXEC);
  eq('F3  the pre-step boundary flushed the queued event',
    h.modeEvents(agent), ['quick']);

  // A session that always refuses appends still routes (live truth).
  const agent2 = h.add(modelAgent('session-f2'));
  agent2.session.append = () => { throw new Error('always reentrant'); };
  h.claim(agent2, userText('/quicktask go'), 1);
  await h.preStep(agent2, [userText('/quicktask go')], { turn: 1 });
  routeEq('F4  a permanently refusing host still routes the mode', agent2.current, EXEC);

  // A restarted engine re-latches from the folded projection.
  const agent3 = h.add(modelAgent('session-f3'));
  h.claim(agent3, userText('/hardtask go'), 1);
  eq('F5  the first engine appended the hard event',
    h.modeEvents(agent3), ['hard']);

  const raw2 = config();
  const h2 = harness(raw2);
  const resurrected = h2.add(modelAgent('session-f3', {
    session: {
      header: {},
      events: [...agent3.session.events],
      requestHeader: () => ({ config: DEFAULT_ROUTE }),
      append: (type, data) => { resurrected.session.events.push({ type, data }); },
    },
    current: undefined,
  }));
  resurrected.session.append = (type, data) => { resurrected.session.events.push({ type, data }); };
  h2.claim(resurrected, userText('plain after restart'), 1);
  await h2.preStep(resurrected, [userText('plain after restart')], { turn: 1 });
  routeEq('F6  the restarted engine re-latched and routes planning',
    resurrected.current, PLAN);
  check('F7  the re-latch is logged',
    h2.logs.some(([level, message]) => level === 'info' && message.includes('re-latched the hard mode')),
    'no re-latch log');
  // No restore memory across a restart: the exit restores nothing.
  h2.claim(resurrected, userText('/hardtask off'), 2);
  await h2.preStep(resurrected, [userText('/hardtask off')], { turn: 2 });
  routeEq('F8  the exit after a restart restores no pick and routes main',
    resurrected.current, MAIN);

  // The projection itself is registered and folds (light wiring check; the
  // full fold contract lives in usage-projection.test.mjs).
  check('F9  the modelManagerMode projection is registered',
    h.registered.has('modelManagerMode'));
  const def = h.registered.get('modelManagerMode');
  eq('F10 the projection folds the session events',
    def.apply(def.init({}, 0), { type: 'model-manager/mode', data: { mode: 'quick' } }), { mode: 'quick' });
}

// ===========================================================================
console.log('\n--- G. the surfaces: report, routes, cheat sheet, logs ---');
// ===========================================================================
{
  const h = harness(config());
  const agent = h.add(modelAgent('session-g'));
  h.claim(agent, userText('/quicktask go'), 1);
  await h.preStep(agent, [userText('/quicktask go')], { turn: 1 });

  const tool = h.tool();
  const report = await tool.execute({ action: 'report' });
  check('G1  the report prints the Quick/Hard mode block',
    report.includes('Quick/Hard mode:') && report.includes('→ quick (every turn on the execution role until turned off)'),
    report.split('\n').find((line) => line.includes('Quick/Hard')) ?? '(no block)');
  const routes = await tool.execute({ action: 'routes' });
  check('G2  routes describes the mode switch contract',
    routes.includes('/quicktask — switches the session to the execution role')
      && routes.includes('until the mode is turned off (the composer mode button or /quicktask off'),
    routes.split('\n').find((line) => line.startsWith('Quick-task')) ?? '(no line)');
  check('G3  routes keeps readimage one-turn wording',
    routes.includes('the turn carrying it runs on the vision role (one turn only'),
    routes.split('\n').find((line) => line.startsWith('Read-image')) ?? '(no line)');
  const sheet = h.cheatSheet();
  check('G4  the cheat sheet teaches the mode switch',
    sheet.includes('switch the session to the execution tier') && sheet.includes('until the mode is turned off'),
    sheet.slice(0, 200));
  check('G5  the registration log line names the mode contract',
    h.logs.some(([level, message]) => level === 'info'
      && message.includes('registered the /quicktask command')
      && message.includes('switches the session to the execution role until the mode is turned off')),
    'no registration log');

  // The report block disappears once the mode is off.
  h.claim(agent, userText('/quicktask off'), 2);
  const report2 = await tool.execute({ action: 'report' });
  check('G6  the report drops the block after the exit',
    !report2.includes('Quick/Hard mode:'), 'the block survived the exit');
}

// ===========================================================================
console.log('\n--- H. the 0.1.x request path ---');
// ===========================================================================
{
  const h = harness(config());
  const agent = h.add(requestAgent('session-h'));
  h.claim(agent, userText('/quicktask go'), 1);
  // The claim seam returns early without a selection surface (0.1.x), so the
  // pre-step batch scan is what latches the mode — the same seam contract the
  // one-turn commands hold on 0.1.
  await h.preStep(agent, [userText('/quicktask go')], { turn: 1 });
  const decision = await h.request(agent, DEFAULT_ROUTE, 1, 1);
  routeEq('H1  the 0.1.x request rewrites to execution', decision, EXEC);
  await h.preStep(agent, [userText('plain')], { turn: 2 });
  const plain = await h.request(agent, DEFAULT_ROUTE, 2, 1);
  routeEq('H2  a later 0.1.x plain turn ALSO rewrites (sticky)', plain, EXEC);
  h.claim(agent, userText('/quicktask off'), 3);
  await h.preStep(agent, [userText('/quicktask off')], { turn: 3 });
  const after = await h.request(agent, DEFAULT_ROUTE, 4, 1);
  routeEq('H3  the 0.1.x turn after the exit routes main', after, MAIN);
}

// ===========================================================================
console.log('\n--- I. disposal and cleanup ---');
// ===========================================================================
{
  const h = harness(config());
  const agent = h.add(modelAgent('session-i'));
  // A host that refuses every append: the mode is live-only, so disposal is
  // final for it. (A mode whose event DID land re-latches after a rebirth —
  // that durability is pinned by F6.)
  agent.session.append = () => { throw new Error('always reentrant'); };
  h.claim(agent, userText('/quicktask go'), 1);
  await h.preStep(agent, [userText('/quicktask go')], { turn: 1 });
  routeEq('I1  the mode routes before disposal', agent.current, EXEC);
  h.emit('agent/disposed', { agent });
  h.claim(agent, userText('plain'), 2);
  await h.preStep(agent, [userText('plain')], { turn: 2 });
  routeEq('I2  a live-only mode dies with the session (no log to restore from)',
    agent.current, MAIN);
}

process.on('exit', () => {
  console.log(`TALLY: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
});
