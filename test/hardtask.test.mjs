/**
 * Hard-task command suite for @darkbear9494/dsh-model-manager (0.9.0).
 *
 * The feature under test: `/hardtask` puts ONE turn on the planning role —
 * the same one-turn contract `/readimage` (0.7.0) holds for vision and
 * `/quicktask` (0.7.1) for execution, pointed at the CAPABLE end instead:
 * the turn carrying the gesture runs on the planning tier, every later step
 * of that same turn stays there (tool loop), and the next message without
 * the gesture routes normally again. It exists for the request that needs
 * the most capable model the profile has — a root-cause investigation, an
 * architecture decision, a research-and-synthesize task.
 *
 * The 0.9.0 engine keeps that 0.7.1 turn-command machinery shared by all
 * three commands, so this suite pins the hard-task specifics on top of the
 * same four halves:
 *
 *   - the pure helpers: `normalizeHardTaskCommand` (config grammar, same
 *     shared normalizer as read-image) and `commandGestureInMessages` (the
 *     generic gesture scanner; `readImageGestureInMessages` is its 0.7.0
 *     alias export);
 *   - the COMMAND path: a real harness command registered through the
 *     `commands` service WITHOUT attachment support — the executor refuses
 *     an invocation carrying attachments before dispatch, and the handler
 *     defends the same contract defensively. The handler forwards ONE
 *     frozen user message (token included, so the claim-boundary scan still
 *     sees the gesture) via `agent.followup()`;
 *   - the TURN-KEYED override: `agent/inbox/claimed` binds the override to
 *     the turn number that owns the gesture and selects planning through
 *     `agent.model.select()` (DSH 0.2.x); `agent/pre-step` keeps planning
 *     for every later step of that turn and ends the override when a
 *     DIFFERENT turn arrives — handing a remembered composer pick back;
 *     `agent/request` records role `planning`, trigger `command:hardtask`;
 *   - the LEGACY 0.1.x path: no selection surface, so the pre-step batch
 *     binds via `payload.turn` and `agent/request` rewrites the resolved
 *     route for the commanded turn only; a composer pick never vetoes role
 *     routing, so the turn after the command routes `main` again.
 *
 * Hard-task-specific corners this suite adds over the read-image and
 * quick-task suites: the both-gesture precedence in BOTH directions —
 * `/readimage /hardtask` binds vision (the image is physically in the
 * message and only a vision-capable model can serve it) while
 * `/hardtask /quicktask` binds planning (a hard task on execution may fail
 * outright, a quick task on planning merely costs more) — the contract that
 * a hard-task turn is a MODEL choice, not plan mode (the trigger is
 * `command:hardtask`, never `plan-mode`; nothing sticky survives the turn;
 * the engine only ever READS the plan-mode controller), plan mode and
 * planning skills in the same turn (the command owns its turn and the
 * plan/skill role returns afterwards), a read-image turn chaining into a
 * quick-task turn and then a hard-task turn, and the THREE-WAY name
 * collisions of the one-turn commands (hard-task against read-image in both
 * directions, and hard-task against quick-task, which resolves first-wins in
 * the `readImage → hardTask → quickTask` order).
 *
 * Run: node test/hardtask.test.mjs   (or: npm test)
 */
import { PLUGIN } from './paths.mjs';

const plugin = await import(PLUGIN);
const {
  readConfig, normalizeHardTaskCommand, normalizeQuickTaskCommand, normalizeReadImageCommand,
  commandGestureInMessages, readImageGestureInMessages, DEFAULT_HARD_TASK_COMMAND,
} = plugin;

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
// mock world (mirrors readimage.test.mjs)
// ---------------------------------------------------------------------------
const PK = 'pku-corpus';
// One unmistakable model per tier, so an applied route identifies its role.
const MAIN = { provider: PK, model: 'main-tier' };
const PLAN = { provider: PK, model: 'planning-tier' };
const EXEC = { provider: PK, model: 'execution-tier' };
const VISION = { provider: PK, model: 'vision-tier' };
// The deployment default a top-level session rides before `main` rewrites it.
const DEFAULT_ROUTE = { provider: PK, model: 'session-default' };
// A route a person picked in the composer; an origin fact, not a routing lock.
// Role routing still applies over it; a one-turn command hands it back to the
// UI after its turn, and the next plain turn then routes `main` again.
const COMPOSER = { provider: 'user-picked', model: 'composer-choice' };
// An admitted image attachment block (read-image territory, not hard-task).
const IMG = { type: 'image', url: 'data:image/png;base64,AAAA' };

/** Plugin config with every tier configured; strategy overrides come in. */
const config = (strategy = {}, roles = {}) => ({
  roles: {
    main: { models: [MAIN] },
    planning: { models: [PLAN] },
    execution: { models: [EXEC] },
    vision: { models: [VISION] },
    ...roles,
  },
  strategy: { mode: 'hybrid', ...strategy },
  // No update checks: a test process must never reach the network.
  update: { enabled: false },
});

/** A direct user message whose only text block says `text`. */
const userText = (text) => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
const ev = (type, data) => ({ type, data });

/**
 * A DSH 0.2.x agent: `model.current()` answers the recorded selection or the
 * creation route; `model.select()` records one; `followup()` captures the
 * messages the command handler queues. `options` is the creation route, which
 * is how the manager tells a hand-picked model from the deployment default.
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
  session: { header: {}, events: [] },
  ...opts,
});

/**
 * One engine with its own handler map, projection registry, agent roster,
 * command registrations and prompt sections.
 *
 * @param raw - plugin config handed to `apply` (kept mutable: the volatile
 *              reload test edits it in place, the way a Settings save does).
 * @param options.commands - `false` removes the commands service.
 */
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
      if (options.stateOf !== undefined && Object.hasOwn(options.stateOf, key)) return options.stateOf[key];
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

  /** The claim boundary, exactly as dsh-agent-loop drives it. */
  const claim = (agent, message, turn = 1) =>
    handlers.get('agent/inbox/claimed')?.({ agent, message, turn });
  /** The agent/pre-step seam, with a caller-shaped turn/step and decision. */
  const preStep = (agent, messages, opts = {}) => handlers.get('agent/pre-step')(
    { agent, messages, turn: opts.turn ?? 1, step: opts.step ?? 1, signal: undefined },
    async () => opts.decision ?? { kind: 'enter', messages: [] },
  );
  const request = (agent, resolved = DEFAULT_ROUTE, turn = 1, step = 1) =>
    handlers.get('agent/request')({ agent, turn, step, signal: undefined }, async () => resolved);
  const emit = (event, ...args) => handlers.get(event)?.(...args);

  return {
    handlers, registrations, registered, tools, logs, roster, childRows, commands, sections,
    claim, preStep, request, emit,
    add: (agent) => { roster.push(agent); return agent; },
    tool: () => tools.find((candidate) => candidate.name === 'model_manager'),
    /** The live (non-disposed) command registration under `name`, if any. */
    command: (name) => commands.find((entry) => entry.definition.name === name && !entry.disposed)?.definition,
    /** The routing cheat sheet the systemPrompt section renders. */
    cheatSheet: () => sections.find((section) => section.name === 'model-manager')?.text?.() ?? '',
  };
}

// ===========================================================================
console.log('--- A. strategy.hardTaskCommand configuration ---');
// ===========================================================================
{
  eq('A1  DEFAULT_HARD_TASK_COMMAND is exported as "hardtask"',
    DEFAULT_HARD_TASK_COMMAND, 'hardtask');
  eq('A2  an absent hardTaskCommand takes the built-in default',
    readConfig({}).strategy.hardTaskCommand, 'hardtask');
  eq('A3  an explicit "" disables the command',
    readConfig({ strategy: { hardTaskCommand: '' } }).strategy.hardTaskCommand, '');
  eq('A4  a mixed-case name is trimmed and lowercased',
    readConfig({ strategy: { hardTaskCommand: '  Hard-Task  ' } }).strategy.hardTaskCommand, 'hard-task');
  eq('A5  an underscore name is refused (kebab grammar)',
    readConfig({ strategy: { hardTaskCommand: 'hard_task' } }).strategy.hardTaskCommand, '');
  check('A6  a valid rename adds no warning',
    readConfig({ strategy: { hardTaskCommand: 'fast' } }).warnings.length === 0);
  check('A7  disabling with "" adds no warning',
    readConfig({ strategy: { hardTaskCommand: '' } }).warnings.length === 0);
  {
    const warnings = readConfig({ strategy: { hardTaskCommand: 'hard_task' } }).warnings;
    check('A8  the invalid name warns naming strategy.hardTaskCommand',
      warnings.length === 1 && warnings[0].includes('strategy.hardTaskCommand')
        && warnings[0].includes('hard_task') && warnings[0].includes('disabled'),
      JSON.stringify(warnings));
  }
  eq('A9  a volatile ref is unwrapped',
    readConfig({ strategy: { get: () => ({ hardTaskCommand: 'fast' }) } }).strategy.hardTaskCommand, 'fast');
  eq('A10 malformed values take the default, never disable silently',
    [normalizeHardTaskCommand(undefined), normalizeHardTaskCommand(null),
      normalizeHardTaskCommand(42), normalizeHardTaskCommand({}), normalizeHardTaskCommand(['hardtask'])],
    ['hardtask', 'hardtask', 'hardtask', 'hardtask', 'hardtask']);
  eq('A11 explicit emptiness is honoured',
    [normalizeHardTaskCommand('', []), normalizeHardTaskCommand('   ', [])], ['', '']);
  eq('A12 trimming and lowercasing apply',
    normalizeHardTaskCommand('  Hard-Task  '), 'hard-task');
  {
    const warnings = [];
    eq('A13 non-kebab names disable the command',
      [normalizeHardTaskCommand('hard_task', warnings), normalizeHardTaskCommand('hard task', warnings),
        normalizeHardTaskCommand('-bad', warnings), normalizeHardTaskCommand('bad-', warnings),
        normalizeHardTaskCommand('a/b', warnings)],
      ['', '', '', '', '']);
    check('A14 every refusal warned once',
      warnings.length === 5 && warnings.every((w) => w.includes('not a lowercase kebab-case name')),
      JSON.stringify(warnings));
  }
  eq('A15 a name starting with a digit is refused',
    normalizeHardTaskCommand('1hard', []), '');
  check('A16 the shared normalizer keeps the read-image and quick-task grammar intact',
    normalizeReadImageCommand('Read-Image', []) === 'read-image'
      && normalizeReadImageCommand('read_image', []) === ''
      && normalizeReadImageCommand(undefined) === 'readimage'
      && normalizeQuickTaskCommand('Quick-Task', []) === 'quick-task'
      && normalizeQuickTaskCommand('quick_task', []) === ''
      && normalizeQuickTaskCommand(undefined) === 'quicktask');
  check('A17 commandGestureInMessages is the 0.7.0 alias export',
    commandGestureInMessages === readImageGestureInMessages);
  eq('A18 a schema-validated empty config defaults to "hardtask"',
    readConfig(new plugin.Config({})).strategy.hardTaskCommand, 'hardtask');
  check('A19 the schema rejects a non-string hardTaskCommand',
    throws(() => new plugin.Config({ strategy: { hardTaskCommand: 42 } })), 'the schema accepted a number');
  check('A20 an unknown strategy key still warns (the new key is known)',
    !readConfig({ strategy: { hardTaskCommand: 'fast', surprise: 1 } }).warnings
      .some((w) => w.includes('hardTaskCommand')), 'the new key itself warned');
}

// ===========================================================================
console.log('\n--- B. the pure gesture scanner (commandGestureInMessages) ---');
// ===========================================================================
{
  eq('B1  a bare /hardtask gesture is found',
    commandGestureInMessages([userText('/hardtask')], 'hardtask'), true);
  eq('B2  the gesture inside a sentence is found',
    commandGestureInMessages([userText('please /hardtask rename the variable')], 'hardtask'), true);
  eq('B3  the gesture after a newline is found',
    commandGestureInMessages([userText('\t/hardtask\n')], 'hardtask'), true);
  eq('B4  a renamed command is found under its new name',
    commandGestureInMessages([userText('/fast look')], 'fast'), true);
  eq('B5  an empty command name never matches',
    commandGestureInMessages([userText('/hardtask')], ''), false);
  eq('B6  a non-string command never matches',
    [commandGestureInMessages([userText('/hardtask')], undefined),
      commandGestureInMessages([userText('/hardtask')], 42)], [false, false]);
  eq('B7  a file path is not a gesture',
    commandGestureInMessages([userText('run /usr/bin/env now')], 'hardtask'), false);
  eq('B8  a/hardtask is not a gesture (the slash needs a word boundary before it)',
    commandGestureInMessages([userText('see a/hardtask here')], 'hardtask'), false);
  eq('B9  a trailing comma does not extend the token',
    commandGestureInMessages([userText('see /hardtask, then stop')], 'hardtask'), false);
  eq('B10 fractions never match',
    commandGestureInMessages([userText('about 1/2 of the work')], 'hardtask'), false);
  eq('B11 longer or hyphenated variants do not match',
    [commandGestureInMessages([userText('/hardtasks look')], 'hardtask'),
      commandGestureInMessages([userText('/hard-task look')], 'hardtask'),
      commandGestureInMessages([userText('/hardtask look')], 'fast')],
    [false, false, false]);
  eq('B12 the gesture is case-sensitive like the harness grammar',
    commandGestureInMessages([userText('/HardTask look')], 'hardtask'), false);
  eq('B13 non-user sources cannot forge the gesture',
    [commandGestureInMessages([{ source: { kind: 'skill-invocation', name: 'hardtask' } }], 'hardtask'),
      commandGestureInMessages([{ source: { kind: 'model' }, content: [{ type: 'text', text: '/hardtask' }] }], 'hardtask'),
      commandGestureInMessages([{ source: { kind: 'tool' }, content: [{ type: 'text', text: '/hardtask' }] }], 'hardtask'),
      commandGestureInMessages([{ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '/hardtask' }] }], 'hardtask')],
    [false, false, false, false]);
  eq('B14 hostile shapes are inert, never a throw',
    [commandGestureInMessages(null, 'hardtask'), commandGestureInMessages(undefined, 'hardtask'),
      commandGestureInMessages('not-an-array', 'hardtask'),
      commandGestureInMessages([null, 7, 'x', { source: null }, { source: 42 }], 'hardtask'),
      commandGestureInMessages([{ source: { kind: 'user' }, content: [null, 'x', { type: 'text' }, { type: 'text', text: null }] }], 'hardtask')],
    [false, false, false, false, false]);
  eq('B15 a nested garbage batch still finds the real gesture',
    commandGestureInMessages([null, { source: { kind: 'user' }, content: [42, { type: 'text', text: ' /hardtask ' }] }], 'hardtask'),
    true);
}

// ===========================================================================
console.log('\n--- C. command registration and the forwarding handler ---');
// ===========================================================================
{
  const h = harness(config());
  const def = h.command('hardtask');
  check('C1  apply registers a command named "hardtask"', def !== undefined,
    h.commands.map((entry) => entry.definition.name).join(',') || '(none)');
  check('C2  the command declares NO attachment support (the executor refuses them)',
    def?.input?.attachments !== true, JSON.stringify(def?.input));
  check('C3  the command declares a non-empty input hint',
    typeof def?.input?.hint === 'string' && def.input.hint.trim() !== '', JSON.stringify(def?.input));
  check('C4  the command exposes a handler function', typeof def?.handler === 'function');
  check('C5  the command carries a non-empty description',
    typeof def?.description === 'string' && def.description.trim() !== '');
  check('C6  exactly one live command is named "hardtask" (the /readimage sibling registers too)',
    h.commands.filter((entry) => entry.definition.name === 'hardtask' && !entry.disposed).length === 1,
    h.commands.map((entry) => entry.definition.name).join(','));
}

{
  // The happy path: ONE frozen user message, token included, no attachments.
  const h = harness(config());
  const a = h.add(modelAgent('c7'));
  const result = h.command('hardtask').handler({ agent: a, rawInput: ' rename this variable', attachments: [], signal: undefined });
  eq('C7  a task returns success', result, { kind: 'success' });
  check('C8  exactly one message was forwarded', a.forwarded.length === 1, `${a.forwarded.length} messages`);
  const msg = a.forwarded[0];
  eq('C9  the forwarded message is a user message', msg?.role, 'user');
  eq('C10 the forwarded source is a direct user source', msg?.source, { kind: 'user' });
  check('C11 the forwarded id is a fresh UUID',
    typeof msg?.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(msg.id),
    String(msg?.id));
  eq('C12 the text block rebuilds the original line, token included',
    msg?.content?.[0], { type: 'text', text: '/hardtask rename this variable' });
  check('C13 the message, source, content and text block are frozen',
    Object.isFrozen(msg) && Object.isFrozen(msg.source) && Object.isFrozen(msg.content) && Object.isFrozen(msg.content[0]));
  // A second invocation must mint a different identity.
  h.command('hardtask').handler({ agent: a, rawInput: ' again', attachments: [] });
  check('C14 a second forwarded message gets a different UUID', a.forwarded[1]?.id !== msg?.id);
  eq('C15 the second line keeps its own raw input verbatim',
    a.forwarded[1]?.content?.[0]?.text, '/hardtask again');
}

{
  // Bare command: usage error; attachments are refused outright.
  const h = harness(config());
  const a = h.add(modelAgent('c16'));
  const bare = h.command('hardtask').handler({ agent: a, rawInput: '   ', attachments: [] });
  check('C16 a whitespace-only bare command is a usage error',
    bare?.kind === 'error' && typeof bare.text === 'string' && bare.text.includes('usage:'), JSON.stringify(bare));
  eq('C16b the usage error names the planning model and the hard-task shape',
    bare?.text,
    'usage: /hardtask <hard task or question> — the message runs on the planning model for one turn');
  check('C17 the usage error forwards nothing', a.forwarded.length === 0);
  const withImage = h.command('hardtask').handler({ agent: a, rawInput: 'look', attachments: [IMG] });
  check('C18 attachments are refused: hard-task is text only',
    withImage?.kind === 'error' && typeof withImage.text === 'string' && withImage.text.includes('text only'),
    JSON.stringify(withImage));
  check('C19 the refused attachment forwards nothing', a.forwarded.length === 0);
  // A non-string rawInput is treated as empty, not coerced into the line.
  const nonString = h.command('hardtask').handler({ agent: a, rawInput: 42, attachments: [] });
  check('C20 a non-string rawInput without attachments is a usage error',
    nonString?.kind === 'error' && nonString.text.includes('usage:'), JSON.stringify(nonString));
}

{
  // Every refusal path: an error result, never a throw, nothing forwarded.
  const refuse = (label, raw, invocation, fragment) => {
    const h = harness(raw);
    const a = h.add(modelAgent('refusal'));
    let result;
    let thrown;
    try { result = h.command('hardtask').handler(invocation(a)); } catch (error) { thrown = error; }
    check(label, thrown === undefined && result?.kind === 'error'
      && typeof result.text === 'string' && result.text.includes(fragment) && a.forwarded.length === 0,
      thrown?.message ?? JSON.stringify(result));
  };
  refuse('C21 a disabled manager refuses the command', { ...config(), enabled: false },
    (a) => ({ agent: a, rawInput: 'look', attachments: [] }), 'disabled');
  refuse('C22 advisory mode refuses the command', config({ mode: 'advisory' }),
    (a) => ({ agent: a, rawInput: 'look', attachments: [] }), 'advisory');
  refuse('C23 zero planning models refuse the command',
    config({}, { planning: { models: [] } }),
    (a) => ({ agent: a, rawInput: 'look', attachments: [] }), 'no planning model');
  refuse('C24 an agent without followup refuses the command', config(),
    (a) => ({ agent: { ...a, followup: undefined }, rawInput: 'look', attachments: [] }), 'no agent inbox');
  refuse('C25 a missing agent refuses the command', config(),
    () => ({ rawInput: 'look', attachments: [] }), 'no agent inbox');
  refuse('C26 an aborted signal refuses the command', config(),
    (a) => ({ agent: a, rawInput: 'look', attachments: [], signal: { aborted: true } }), 'cancelled');
  refuse('C27 a throwing followup becomes an error result, never a throw', config(),
    (a) => ({ agent: { ...a, followup: () => { throw new Error('inbox closed'); } }, rawInput: 'look', attachments: [] }), 'inbox closed');
}

// ===========================================================================
console.log('\n--- D. volatile reload re-arms the command ---');
// ===========================================================================
{
  // A Settings save renames the command: the old registration is disposed and
  // the new name is armed, with no restart and no re-apply.
  const raw = config();
  const h = harness(raw);
  check('D1  the boot registration is "hardtask"', h.command('hardtask') !== undefined);
  const before = h.commands.find((entry) => entry.definition.name === 'hardtask');
  raw.strategy.hardTaskCommand = 'fast';
  h.emit('loader/volatile-update');
  check('D2  the rename disposes the old registration', before?.disposed === true);
  check('D3  the rename registers the new name', h.command('fast') !== undefined,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  check('D4  the old name is no longer live', h.command('hardtask') === undefined);
  // The gesture scan follows the live config name too.
  const renamed = h.add(modelAgent('d5'));
  h.claim(renamed, userText('/fast rename the variable'), 1);
  routeEq('D5  the renamed gesture routes planning', renamed.current, PLAN);
  const stale = h.add(modelAgent('d6'));
  h.claim(stale, userText('/hardtask rename the variable'), 1);
  routeEq('D6  the old gesture no longer binds after the rename', stale.current, MAIN);
}

{
  // The disabling "" disposes the registration and registers nothing.
  const raw = config();
  const h = harness(raw);
  const before = h.commands.find((entry) => entry.definition.name === 'hardtask');
  raw.strategy.hardTaskCommand = '';
  h.emit('loader/volatile-update');
  check('D7  the disabling save disposes the registration', before?.disposed === true);
  check('D8  no live registration remains under the disabled name',
    h.command('hardtask') === undefined,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  const a = h.add(modelAgent('d9'));
  h.claim(a, userText('/hardtask rename this'), 1);
  routeEq('D9  the gesture is inert once the command is disabled', a.current, MAIN);
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Hard-task command:'));
  check('D10 routes reports the disabled state after the save',
    line !== undefined && line.includes('(disabled)'), line ?? '(none)');
}

{
  // An invalid name on a save warns and disables, exactly like at boot.
  const raw = config();
  const h = harness(raw);
  raw.strategy.hardTaskCommand = 'Bad_Name';
  h.emit('loader/volatile-update');
  check('D11 the invalid save logs the kebab-grammar warning',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('strategy.hardTaskCommand')
      && message.includes('not a lowercase kebab-case name')),
    h.logs.map(([, m]) => m).join(' | '));
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Hard-task command:'));
  check('D12 routes reports the disabled state for the invalid name',
    line !== undefined && line.includes('(disabled)'), line ?? '(none)');
}

{
  // A name colliding with the read-image command resolves first-wins: the
  // registry itself would only shadow, so the manager refuses the duplicate.
  const raw = config();
  const h = harness(raw);
  check('D13 both commands boot under their own names',
    h.command('hardtask') !== undefined && h.command('readimage') !== undefined);
  raw.strategy.hardTaskCommand = 'readimage';
  h.emit('loader/volatile-update');
  check('D14 the colliding save leaves read-image registered', h.command('readimage') !== undefined);
  check('D15 the colliding save registers no second "readimage"',
    h.commands.filter((entry) => entry.definition.name === 'readimage' && !entry.disposed).length === 1,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  check('D16 the collision is warned, naming the losing key',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('strategy.hardTaskCommand')
      && message.includes('hard-task')),
    h.logs.map(([, m]) => m).join(' | '));
  // The gesture scan stays consistent with the registration: /readimage wins.
  const a = h.add(modelAgent('d17'));
  h.claim(a, userText('/readimage look at this'), 1);
  routeEq('D17 the shared token binds read-image, matching the registry', a.current, VISION);
  // An unchanged save must not repeat the collision warning.
  const warnsBefore = h.logs.filter(([level]) => level === 'warn').length;
  h.emit('loader/volatile-update');
  const warnsAfter = h.logs.filter(([level]) => level === 'warn').length;
  check('D18 an unchanged save does not re-warn the collision', warnsAfter === warnsBefore,
    `${warnsBefore} -> ${warnsAfter}`);
  // routes explains the collision instead of claiming a missing service.
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Hard-task command:'));
  check('D19 routes names the collision, not a missing commands service',
    line !== undefined && line.includes('collides with the read-image command') && line.includes('routes vision'),
    line ?? '(none)');
}

{
  // The REVERSE collision: read-image pointing at the hard-task name. The
  // earlier command still wins, so /hardtask becomes an attachment-accepting
  // vision command and the hard-task command is the one skipped.
  const raw = config();
  const h = harness(raw);
  raw.strategy.readImageCommand = 'hardtask';
  h.emit('loader/volatile-update');
  check('D20 the reverse collision registers read-image under the shared name',
    h.command('hardtask')?.input?.attachments === true,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  check('D21 the reverse collision is warned for the hard-task key',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('strategy.hardTaskCommand')),
    h.logs.map(([, m]) => m).join(' | '));
  const a = h.add(modelAgent('d22'));
  h.claim(a, userText('/hardtask read this'), 1);
  routeEq('D22 the shared token binds read-image even in the reverse collision', a.current, VISION);
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Hard-task command:'));
  check('D23 routes explains the reverse collision too',
    line !== undefined && line.includes('collides with the read-image command'), line ?? '(none)');
}

{
  // The THIRD collision: hard-task pointing at the quick-task name. Hard-task
  // comes EARLIER in TURN_COMMANDS, so it keeps /quicktask and the quick-task
  // command is the one skipped — the opposite direction from the read-image
  // pair above, where the hard-task command loses.
  const raw = config();
  const h = harness(raw);
  raw.strategy.hardTaskCommand = 'quicktask';
  h.emit('loader/volatile-update');
  check('D24 the hard-task command keeps the shared name (no attachment support)',
    h.command('quicktask') !== undefined && h.command('quicktask')?.input?.attachments !== true,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  check('D25 exactly one live "quicktask" registration remains: the hard-task one',
    h.commands.filter((entry) => entry.definition.name === 'quicktask' && !entry.disposed).length === 1,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  check('D26 the collision warns, naming the losing quick-task key',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('strategy.quickTaskCommand')
      && message.includes('quick-task')),
    h.logs.map(([, m]) => m).join(' | '));
  const a = h.add(modelAgent('d27'));
  h.claim(a, userText('/quicktask look'), 1);
  routeEq('D27 the shared token binds planning, matching the hard-task owner', a.current, PLAN);
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Quick-task command:'));
  check('D28 routes explains the quick-task side of the collision',
    line !== undefined && line.includes('collides with the hard-task command') && line.includes('routes planning'),
    line ?? '(none)');
}

// ===========================================================================
console.log('\n--- E. the turn-keyed override (DSH 0.2.x selection transport) ---');
// ===========================================================================
{
  // The full lifecycle: claim -> model.current read -> pre-step -> request,
  // through a tool-loop step and into the next plain turn.
  const h = harness(config());
  const a = h.add(modelAgent('e3'));
  h.claim(a, userText('/hardtask what does this error mean?'), 1);
  eq('E3  the claimed gesture selects the planning route', a.selections.at(-1), PLAN);
  routeEq('E4  model.current() reads planning after the claim', a.model.current(), PLAN);
  await h.preStep(a, [userText('/hardtask what does this error mean?')], { turn: 1, step: 1 });
  check('E5  the first pre-step does not reselect the same route', a.selections.length === 1, `${a.selections.length} selections`);
  const fixed = { ...PLAN };
  const out = await h.request(a, fixed, 1, 1);
  check('E6  the request returns the step-fixed route by identity', out === fixed);
  routeEq('E7  the commanded request rides planning', out, PLAN);
  // A tool-loop step of the SAME turn: no new claim, still planning.
  await h.preStep(a, [], { turn: 1, step: 2 });
  routeEq('E8  a later step of the commanded turn keeps planning', a.model.current(), PLAN);
  check('E9  the later step does not reselect', a.selections.length === 1);
  await h.request(a, { ...PLAN }, 1, 2);
  // Usage and trigger are recorded for the commanded turn.
  const usage = await h.tool().execute({ action: 'usage' });
  check('E10 usage records the planning role for the commanded turn',
    usage.includes('planning  pku-corpus/planning-tier') && usage.includes('2 req'), usage);
  check('E11 the selection log names the planning role and the command trigger',
    h.logs.some(([level, message]) => level === 'info' && message.includes('(planning)') && message.includes('command:hardtask')),
    h.logs.map(([, m]) => m).join(' | '));
  const report = await h.tool().execute({ action: 'report' });
  check('E12 report prints the Hard-task command trigger block',
    report.includes('Hard-task command:') && report.includes('→ /hardtask'), report.slice(0, 200));
  // The NEXT turn claiming a plain message returns to main.
  h.claim(a, userText('thanks, now design the fix'), 2);
  eq('E13 the next plain turn selects main again', a.selections.at(-1), MAIN);
  await h.preStep(a, [], { turn: 2, step: 1 });
  routeEq('E14 the plain turn stays on main', a.model.current(), MAIN);
  const plain = await h.request(a, { ...MAIN }, 2, 1);
  routeEq('E15 the plain request rides main', plain, MAIN);
  const reportAfter = await h.tool().execute({ action: 'report' });
  check('E16 the command trigger block is gone once a plain turn served',
    !reportAfter.includes('Hard-task command:'), reportAfter.split('\n').find((l) => l.includes('Hard-task')) ?? '(none)');
}

{
  // The pre-step seam binds the gesture itself when the claim seam missed it.
  const h = harness(config());
  const a = h.add(modelAgent('e17'));
  await h.preStep(a, [userText('/hardtask rename this')], { turn: 1, step: 1 });
  routeEq('E17 a pre-step batch binds the override without a claim', a.model.current(), PLAN);
  const out = await h.request(a, { ...PLAN }, 1, 1);
  routeEq('E18 the commanded request rides planning', out, PLAN);
  // A pre-step whose turn differs ends the override.
  await h.preStep(a, [], { turn: 2, step: 1 });
  routeEq('E19 a different turn at pre-step ends the override', a.model.current(), MAIN);
  const plain = await h.request(a, { ...MAIN }, 2, 1);
  routeEq('E20 the next turn rides main', plain, MAIN);
}

{
  // Mid-turn steering (same turn number, no gesture) must NOT cancel planning.
  const h = harness(config());
  const a = h.add(modelAgent('e21'));
  h.claim(a, userText('/hardtask rename the variable'), 1);
  h.claim(a, userText('and also the test'), 1);
  routeEq('E21 a mid-turn steering message keeps planning', a.model.current(), PLAN);
  check('E22 the steering message does not reselect', a.selections.length === 1);
  await h.preStep(a, [userText('and also the test')], { turn: 1, step: 2 });
  routeEq('E23 a mid-turn pre-step keeps planning', a.model.current(), PLAN);
}

{
  // Two consecutive gesture turns stay on planning; the third plain turn ends it.
  const h = harness(config());
  const a = h.add(modelAgent('e24'));
  h.claim(a, userText('/hardtask first question'), 1);
  h.claim(a, userText('/hardtask second question'), 2);
  routeEq('E24 a consecutive gesture turn stays on planning', a.model.current(), PLAN);
  check('E25 the consecutive gesture does not reselect the same route', a.selections.length === 1);
  h.claim(a, userText('now summarize'), 3);
  eq('E26 the plain turn after two gesture turns selects main', a.selections.at(-1), MAIN);
}

{
  // A non-integer turn never binds: the override is keyed to a real turn number.
  const h = harness(config());
  const a = h.add(modelAgent('e27'));
  h.handlers.get('agent/inbox/claimed')({ agent: a, message: userText('/hardtask look'), turn: undefined });
  routeEq('E27 a claim with no turn number does not bind the override', a.model.current(), MAIN);
  await h.preStep(a, [userText('/hardtask look')], { turn: '1', step: 1 });
  routeEq('E28 a pre-step with a non-integer turn does not bind either', a.model.current(), MAIN);
}

{
  // A message carrying BOTH the hard-task and quick-task gestures binds
  // hard-task: hard-task comes EARLIER in TURN_COMMANDS, and the misrouting
  // cost is asymmetric — a hard task on execution may fail outright, while a
  // quick task on planning merely costs more. Read-image still outranks both.
  const h = harness(config());
  const a = h.add(modelAgent('e29'));
  h.claim(a, userText('/hardtask /quicktask what does this diagram say?'), 1);
  routeEq('E29 a hard-task+quick-task turn binds planning', a.model.current(), PLAN);
  await h.request(a, { ...PLAN }, 1, 1);
  h.claim(a, userText('/quicktask and now the quick part'), 2);
  routeEq('E30 the next quick-task turn switches to execution', a.model.current(), EXEC);
  // The read-image gesture still owns the first slot of the precedence order.
  h.claim(a, userText('/readimage /hardtask look at this'), 3);
  routeEq('E30b a read-image+hard-task turn still binds vision', a.model.current(), VISION);
}

{
  // A /readimage turn chaining into a /hardtask turn switches roles cleanly,
  // and a plain turn afterwards hands back the composer pick remembered before
  // the FIRST commanded turn, then routes main (the pick is not a lock).
  const h = harness(config());
  const a = h.add(modelAgent('e31', { current: { ...COMPOSER } }));
  h.claim(a, userText('/readimage read this screenshot'), 1);
  routeEq('E31 the read-image turn forces vision over the pick', a.model.current(), VISION);
  await h.request(a, { ...VISION }, 1, 1);
  h.claim(a, userText('/hardtask now a deep design question'), 2);
  eq('E32 the chained hard-task turn selects planning', a.selections.at(-1), PLAN);
  await h.request(a, { ...PLAN }, 2, 1);
  h.claim(a, userText('back to normal work'), 3);
  eq('E33 the pick from before both commands is restored at the end', a.selections[2], COMPOSER);
  routeEq('E34 main routes the plain turn after the restore', a.model.current(), MAIN);
}

{
  // A gesture with NO planning models never binds: unlike vision, planning has
  // no fallback role, so an empty planning tier leaves the gesture inert
  // everywhere — no route to command, no selection, and no report block
  // claiming a turn "ran on planning". The handler and the cheat sheet gate on
  // the same emptiness, so nothing is half-alive.
  const h = harness(config({}, { planning: { models: [] } }));
  const a = h.add(modelAgent('e35'));
  h.claim(a, userText('/hardtask rename this'), 1);
  routeEq('E35 an empty planning tier leaves the gesture inert (main applies)', a.current, MAIN);
  await h.preStep(a, [], { turn: 1, step: 1 });
  await h.request(a, { ...MAIN }, 1, 1);
  check('E36 no hard-task selection was recorded',
    !a.selections.some((s) => s.model === PLAN.model), JSON.stringify(a.selections));
  const report = await h.tool().execute({ action: 'report' });
  check('E37 the report claims no commanded turn for the inert gesture',
    !report.includes('Hard-task command:'), report.split('\n').find((l) => l.includes('Hard-task')) ?? '(none)');
  // The read-image sibling keeps its own contract: vision falls back to
  // execution, so the vision tier alone being empty is not enough to make it
  // inert — a configured execution tier still binds the read-image gesture.
  const h2 = harness(config({}, { vision: { models: [] } }));
  const b = h2.add(modelAgent('e38'));
  h2.claim(b, userText('/readimage look'), 1);
  routeEq('E38 read-image still binds through the vision→execution fallback', b.current, EXEC);
}

// ===========================================================================
console.log('\n--- F. a hand-picked composer model is restored afterwards ---');
// ===========================================================================
{
  // The gesture turn forces planning past the hybrid gate; the next plain
  // turn hands the remembered pick BACK to the UI, then main routes the turn —
  // a composer pick is no longer a routing lock.
  const h = harness(config());
  const a = h.add(modelAgent('f1', { current: { ...COMPOSER } }));
  h.claim(a, userText('/hardtask rename this'), 1);
  eq('F1  the gesture turn forces planning even over a foreign pick', a.selections.at(-1), PLAN);
  routeEq('F2  the commanded turn rides planning', a.model.current(), PLAN);
  await h.request(a, { ...PLAN }, 1, 1);
  // The next plain turn: hand the pick back, then route main over it.
  h.claim(a, userText('back to work'), 2);
  eq('F3  the next plain turn routes main after handing the pick back', a.selections.at(-1), MAIN);
  routeEq('F4  main is the current route again', a.model.current(), MAIN);
  check('F5  the pick was restored, then main replaced it (three selections)',
    a.selections.length === 3 && a.selections[1].provider === COMPOSER.provider && a.selections[1].model === COMPOSER.model,
    JSON.stringify(a.selections));
  check('F6  the restore is logged',
    h.logs.some(([level, message]) => level === 'info' && message.includes('restored the hand-picked user-picked/composer-choice')
      && message.includes('hard-task')),
    h.logs.map(([, m]) => m).join(' | '));
  check('F7  main is applied and logged; the old respected-hand-pick verdict is gone',
    h.logs.some(([level, message]) => level === 'info' && message.includes('selected pku-corpus/main-tier') && message.includes('(main)'))
      && !h.logs.some(([, message]) => message.includes('hand-picked model is respected under hybrid')),
    h.logs.map(([, m]) => m).join(' | '));
  // A further plain turn stays on main (the same route is not reselected).
  h.claim(a, userText('and another thing'), 3);
  routeEq('F8  a further plain turn stays on main', a.model.current(), MAIN);
  check('F9  no further selection was recorded', a.selections.length === 3);
  const out = await h.request(a, { ...MAIN }, 3, 1);
  routeEq('F10 the request returns the main route untouched', out, MAIN);
  const report = await h.tool().execute({ action: 'report' });
  check('F11 the report no longer claims the pick locks the route',
    report.includes('deployment default; automatic routing applies')
      && report.includes('Composer selections do not lock the top-level route.')
      && !report.includes('picked by hand, so main yields'), report.slice(0, 240));
  check('F12 the report records the step route as manager-applied',
    report.includes('step route selected before preparation'), report.slice(0, 240));
}

{
  // A consecutive gesture turn must preserve the ORIGINAL pick for restore,
  // never the planning route the manager itself selected.
  const h = harness(config());
  const a = h.add(modelAgent('f13', { current: { ...COMPOSER } }));
  h.claim(a, userText('/hardtask first'), 1);
  h.claim(a, userText('/hardtask second'), 2);
  check('F13 the consecutive gesture turn does not reselect', a.selections.length === 1);
  h.claim(a, userText('done with the deep stuff'), 3);
  eq('F14 the original pick (not the planning route) is restored after two gesture turns', a.selections[1], COMPOSER);
  check('F15 three selections were recorded: planning, the restored pick, then main',
    a.selections.length === 3 && a.selections[0].model === PLAN.model
      && a.selections[1].model === COMPOSER.model && a.selections[2].model === MAIN.model,
    JSON.stringify(a.selections));
}

{
  // With no foreign pick there is nothing to restore: the next turn rides main.
  const h = harness(config());
  const a = h.add(modelAgent('f16'));
  h.claim(a, userText('/hardtask look'), 1);
  h.claim(a, userText('plain again'), 2);
  eq('F16 a default-driven session restores nothing and selects main', a.selections.at(-1), MAIN);
  check('F17 no composer route appears in the selections',
    !a.selections.some((s) => s.provider === COMPOSER.provider), JSON.stringify(a.selections));
}

{
  // A composer pick made AFTER the commanded turn is newer than the one
  // remembered at command time: the restore must skip the stale memory, not
  // clobber the newer pick. Main then routes the plain turn regardless (a pick
  // is no longer a lock).
  const h = harness(config());
  const a = h.add(modelAgent('f18', { current: { ...COMPOSER } }));
  h.claim(a, userText('/hardtask rename this'), 1);
  routeEq('F18 the commanded turn rides planning over the remembered pick', a.model.current(), PLAN);
  a.current = { provider: 'user-picked', model: 'newer-choice' };
  h.claim(a, userText('back to work'), 2);
  routeEq('F19 the next plain turn routes main over the newer pick', a.model.current(), MAIN);
  check('F20 the stale first pick was never selected back',
    !a.selections.some((s) => s.model === COMPOSER.model), JSON.stringify(a.selections));
  check('F21 main applied over the newer pick; the stale-memory restore was skipped',
    h.logs.some(([level, message]) => level === 'info' && message.includes('selected pku-corpus/main-tier') && message.includes('(main)'))
      && !h.logs.some(([, message]) => message.includes('restored the hand-picked')),
    h.logs.map(([, m]) => m).join(' | '));
}

// ===========================================================================
console.log('\n--- G. precedence: plan mode and planning skills ---');
// ===========================================================================
{
  // Plan mode active + gesture: the commanded role IS plan mode's own role, so
  // the ROUTE alone cannot prove who owns the turn — the selection log must
  // name the command trigger, and the next plain turn must stay on planning.
  const h = harness(config());
  const a = h.add(modelAgent('g1', { __plan: true }));
  h.claim(a, userText('/hardtask rename this'), 1);
  eq('G1  the gesture outranks plan mode for its own turn (the command owns it)', a.selections.at(-1), PLAN);
  check('G1b the selection log proves the command chose the role, not plan mode',
    h.logs.some(([level, message]) => level === 'info' && message.includes('selected pku-corpus/planning-tier')
      && message.includes('(planning)') && message.includes('command:hardtask')),
    h.logs.map(([, m]) => m).join(' | '));
  const beforeG2 = a.selections.length;
  h.claim(a, userText('now design the fix'), 2);
  eq('G2  the next plain turn stays on planning under plan mode', a.selections.at(-1), PLAN);
  check('G2b plan mode reselects nothing: the route was already planning',
    a.selections.length === beforeG2, `${beforeG2} -> ${a.selections.length}`);
}

{
  // A planning skill in the same pre-step batch + gesture: the commanded turn
  // rides planning (the same role the skill wants) and the skill is sticky
  // afterwards. The report's TRIGGER is what distinguishes the two.
  const h = harness(config());
  const a = h.add(modelAgent('g3'));
  await h.preStep(a, [userText('/grilling /hardtask design this')], { turn: 1, step: 1 });
  routeEq('G3  the commanded turn rides planning despite the planning skill', a.model.current(), PLAN);
  const commanded = await h.request(a, { ...PLAN }, 1, 1);
  routeEq('G4  the commanded request rides planning', commanded, PLAN);
  await h.preStep(a, [userText('next question please')], { turn: 2, step: 1 });
  routeEq('G5  the next turn returns to planning (the skill is sticky)', a.model.current(), PLAN);
  // The report reads the last REQUEST's recorded trigger, which is still the
  // commanded one; the skill turn below replaces it.
  const reportCommanded = await h.tool().execute({ action: 'report' });
  check('G6  the report still names the Hard-task command after the commanded request',
    reportCommanded.includes('Hard-task command:') && reportCommanded.includes('→ /hardtask'),
    reportCommanded.slice(0, 240));
  // The planning turn must actually run before its skill trigger replaces the
  // command trigger in the report.
  await h.request(a, { ...PLAN }, 2, 1);
  const report = await h.tool().execute({ action: 'report' });
  check('G7  the report names the planning-skill trigger once the skill turn served',
    report.includes('Planning skill trigger:') && report.includes('→ grilling'), report.slice(0, 240));
  check('G7b the command trigger block is gone once the skill turn served',
    !report.includes('Hard-task command:'), report.split('\n').find((l) => l.includes('Hard-task')) ?? '(none)');
}

// ===========================================================================
console.log('\n--- H. subagent sessions are unaffected ---');
// ===========================================================================
{
  const h = harness(config());
  const parent = h.add(modelAgent('h1-parent'));
  const child = h.add(modelAgent('h1-child', { session: { header: { origin: 'subagent' }, events: [] } }));
  h.childRows.push({ id: child.id, parentId: parent.id, label: '', mode: 'one-shot', createdAt: 1 });
  // Warm the catalog through the awaited request path (factsFor) so the seams
  // have the child's label available, like the eager subagent/start lookup.
  await h.request(child, { ...DEFAULT_ROUTE }, 1, 1);
  // A claimed gesture in a child must NOT bind the override: label drives it.
  h.claim(child, userText('/hardtask do this'), 2);
  routeEq('H1  a child gesture does not bind planning (empty label -> execution inheritance)',
    child.model.current(), EXEC);
  await h.preStep(child, [userText('/hardtask do this')], { turn: 2, step: 1 });
  routeEq('H2  a child pre-step gesture stays label-driven', child.model.current(), EXEC);
  const out = await h.request(child, { ...EXEC }, 2, 1);
  routeEq('H3  the child request rides execution by label, not by gesture', out, EXEC);
  // The parent is unaffected by the child's gesture.
  h.claim(parent, userText('plain parent question'), 1);
  routeEq('H4  the parent still routes main', parent.model.current(), MAIN);
  // The child recorded no command trigger.
  const report = await h.tool().execute({ action: 'report' });
  check('H5  the report has no Hard-task block for the label-driven child',
    !report.includes('Hard-task command:'), report.split('\n').find((l) => l.includes('Hard-task')) ?? '(none)');
}

// ===========================================================================
console.log('\n--- I. the legacy 0.1.x request-rewrite transport ---');
// ===========================================================================
{
  // No selection surface: the claim seam is inert, the pre-step batch binds via
  // payload.turn, and the request rewrites for the commanded turn only. A
  // composer pick never vetoes role routing, so every uncommanded turn rides
  // main — before the bind, and after the command's one turn.
  const h = harness(config(), { stateOf: { modelManagerSelection: { explicit: true } } });
  const a = h.add(requestAgent('i1'));
  h.claim(a, userText('/hardtask look'), 1);
  const beforeBind = await h.request(a, { ...COMPOSER }, 1, 1);
  routeEq('I1  the claim seam alone does not bind on a 0.1.x agent (main routes, not planning)', beforeBind, MAIN);
  await h.preStep(a, [userText('/hardtask rename this')], { turn: 1, step: 1 });
  const commanded = await h.request(a, { ...COMPOSER }, 1, 1);
  routeEq('I2  the commanded turn rewrites the explicit pick to planning', commanded, PLAN);
  const report = await h.tool().execute({ action: 'report' });
  check('I3  the rewrite is recorded as the one-turn hard-task application',
    report.includes('applied (hard-task command, one turn)'), report.slice(0, 240));
  const after = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I4  the next turn routes main again (the pick no longer vetoes)', after, MAIN);
  await h.preStep(a, [], { turn: 2, step: 1 });
  const afterEnd = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I5  ending the override at pre-step still routes main', afterEnd, MAIN);
  const reportAfter = await h.tool().execute({ action: 'report' });
  check('I6  the plain turn after the command is recorded as a normal application',
    reportAfter.includes('applied') && !reportAfter.includes('explicit session selection (respected)'),
    reportAfter.slice(0, 240));
}

{
  // The durable fold variant: a logged model/selection event proves the pick,
  // with no stateOf override — exactly what a resumed session brings.
  const h = harness(config());
  const a = h.add(requestAgent('i7', {
    session: { header: {}, events: [ev('model/selection', { provider: COMPOSER.provider, model: COMPOSER.model })] },
  }));
  await h.preStep(a, [userText('/hardtask rename this')], { turn: 1, step: 1 });
  const commanded = await h.request(a, { ...COMPOSER }, 1, 1);
  routeEq('I7  a durable explicit selection is bypassed for the commanded turn', commanded, PLAN);
  const after = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I8  the durable pick no longer vetoes main on the next turn', after, MAIN);
}

{
  // Without an explicit selection the legacy path rewrites normally: planning
  // for the commanded turn, main for the next.
  const h = harness(config());
  const a = h.add(requestAgent('i9'));
  await h.preStep(a, [userText('/hardtask look')], { turn: 1, step: 1 });
  const commanded = await h.request(a, { ...DEFAULT_ROUTE }, 1, 1);
  routeEq('I9  the commanded turn rewrites the default to planning', commanded, PLAN);
  const after = await h.request(a, { ...DEFAULT_ROUTE }, 2, 1);
  routeEq('I10 the next turn rewrites the default to main', after, MAIN);
}

// ===========================================================================
console.log('\n--- J. the model_manager surfaces and the cheat sheet ---');
// ===========================================================================
{
  const h = harness(config());
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Hard-task command:'));
  check('J1  routes prints a Hard-task command line', line !== undefined, routes.slice(0, 160));
  check('J2  routes names /hardtask and its registration when live',
    line !== undefined && line.includes('/hardtask') && line.includes('Registered as a real command'),
    line ?? '(none)');
  const readImageLine = routes.split('\n').find((l) => l.startsWith('Read-image command:'));
  check('J3  the read-image line still prints beside it',
    readImageLine !== undefined && readImageLine.includes('/readimage'), readImageLine ?? '(none)');
}

{
  const h = harness(config({ hardTaskCommand: '' }));
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Hard-task command:'));
  check('J4  routes reports the disabled state for ""',
    line !== undefined && line.includes('(disabled)'), line ?? '(none)');
}

{
  // No commands service in the composition: the gesture still routes, but the
  // command is NOT registered, and routes says so.
  const h = harness(config(), { commands: false });
  check('J5  no command is registered without the commands service', h.commands.length === 0);
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Hard-task command:'));
  check('J6  routes reports the NOT-registered variant',
    line !== undefined && line.includes('NOT registered (no commands service'), line ?? '(none)');
  const a = h.add(modelAgent('j7'));
  h.claim(a, userText('/hardtask look'), 1);
  routeEq('J7  the plain-text gesture still routes planning without the command', a.model.current(), PLAN);
}

{
  // The cheat sheet advertises the command when the planning tier has models.
  const h = harness(config());
  const sheet = h.cheatSheet();
  check('J8  the cheat sheet mentions /hardtask when planning has models',
    sheet.includes('/hardtask') && sheet.includes('planning'), sheet.slice(0, 260));
}

{
  const h = harness(config({ hardTaskCommand: '' }));
  check('J9  the cheat sheet omits /hardtask when the command is disabled',
    !h.cheatSheet().includes('/hardtask'), h.cheatSheet().slice(0, 200));
}

{
  const h = harness(config({}, { planning: { models: [] } }));
  check('J10 the cheat sheet omits /hardtask when the planning tier has no models',
    !h.cheatSheet().includes('/hardtask'), h.cheatSheet().slice(0, 200));
}

{
  // The handler refuses the command while disabled or advisory, so the sheet
  // must not advertise it either — no empty promises.
  const disabled = harness({ ...config(), enabled: false });
  check('J11 the cheat sheet omits /hardtask while the manager is disabled',
    !disabled.cheatSheet().includes('/hardtask'), disabled.cheatSheet().slice(0, 200));
  const advisory = harness(config({ mode: 'advisory' }));
  check('J12 the cheat sheet omits /hardtask while the manager is advisory',
    !advisory.cheatSheet().includes('/hardtask'), advisory.cheatSheet().slice(0, 200));
}

{
  // A plain turn leaves no command trigger block in the report.
  const h = harness(config());
  const a = h.add(modelAgent('j13'));
  h.claim(a, userText('just a plain question'), 1);
  await h.request(a, { ...MAIN }, 1, 1);
  const report = await h.tool().execute({ action: 'report' });
  check('J13 report has no command trigger block without a commanded turn',
    !report.includes('Hard-task command:'), report.split('\n').find((l) => l.includes('Hard-task')) ?? '(none)');
}

// ===========================================================================
console.log('\n--- K. agent/disposed drops the override cleanly ---');
// ===========================================================================
{
  // After dispose, a fresh gesture on a new agent with the SAME id rebinds
  // cleanly: no stale restore leaks from the disposed session.
  const h = harness(config());
  const first = h.add(modelAgent('k1', { current: { ...COMPOSER } }));
  h.claim(first, userText('/hardtask rename this'), 1);
  eq('K1  the first agent binds planning with the pick remembered', first.selections.at(-1), PLAN);
  h.emit('agent/disposed', { agent: first });
  // A fresh agent reusing the id, riding the deployment default (no pick).
  h.roster.splice(h.roster.indexOf(first), 1);
  const second = h.add(modelAgent('k1'));
  h.claim(second, userText('/hardtask rename that again'), 1);
  eq('K2  a fresh gesture on the reused id rebinds planning', second.selections.at(-1), PLAN);
  h.claim(second, userText('plain turn now'), 2);
  eq('K3  the next turn selects main, not the disposed session\'s pick', second.selections.at(-1), MAIN);
  check('K4  no stale composer restore leaked into the new agent',
    !second.selections.some((s) => s.provider === COMPOSER.provider), JSON.stringify(second.selections));
  check('K5  exactly two selections were recorded on the new agent', second.selections.length === 2);
}

// ===========================================================================
console.log('\n--- L. chaining across the sibling one-turn commands ---');
// ===========================================================================
{
  // Three consecutive messages, each with a different intent: a quick turn on
  // execution, the next on planning, then a plain turn back on main. The
  // override is keyed by turn, so each gesture owns only its own turn and the
  // sibling commands never bleed into each other.
  const h = harness(config());
  const a = h.add(modelAgent('l1'));
  h.claim(a, userText('/quicktask a quick one'), 1);
  eq('L1  the quick-task turn selects execution', a.selections.at(-1), EXEC);
  await h.request(a, { ...EXEC }, 1, 1);
  h.claim(a, userText('/hardtask now the deep design'), 2);
  eq('L2  the chained hard-task turn selects planning', a.selections.at(-1), PLAN);
  await h.request(a, { ...PLAN }, 2, 1);
  h.claim(a, userText('plain summary'), 3);
  eq('L3  the plain turn after both commands selects main', a.selections.at(-1), MAIN);
  check('L4  the three selections are execution, planning, then main, in order',
    a.selections.length === 3 && a.selections[0].model === EXEC.model
      && a.selections[1].model === PLAN.model && a.selections[2].model === MAIN.model,
    JSON.stringify(a.selections));
}

// ===========================================================================
console.log('\n--- M. a hard-task turn is a model choice, not plan mode ---');
// ===========================================================================
{
  // The user-facing contract (0.9.0): `/hardtask` changes only the MODEL
  // serving its turn. Plan mode is the harness's own `/plan` feature; the
  // manager only ever READS the plan-mode controller (planActive has no
  // write path), so a commanded session records the command trigger — never
  // `plan-mode` — escalates nothing, and is back on main with the very next
  // plain turn.
  const h = harness(config());
  const a = h.add(modelAgent('m1'));
  h.claim(a, userText('/hardtask design the migration'), 1);
  routeEq('M1  the commanded turn rides the planning model', a.model.current(), PLAN);
  await h.request(a, { ...PLAN }, 1, 1);
  check('M2  the selection log names the command trigger, never plan-mode',
    h.logs.some(([level, message]) => level === 'info' && message.includes('(planning)')
      && message.includes('command:hardtask'))
      && !h.logs.some(([, message]) => message.includes('plan-mode')),
    h.logs.map(([, m]) => m).join(' | '));
  const report = await h.tool().execute({ action: 'report' });
  check('M3  the report shows the Hard-task block and no skill or plan escalation',
    report.includes('Hard-task command:') && report.includes('→ /hardtask')
      && !report.includes('Planning skill trigger:'),
    report.slice(0, 240));
  h.claim(a, userText('plain follow-up'), 2);
  eq('M4  the next plain turn returns to main — nothing sticky remains', a.selections.at(-1), MAIN);
  check('M5  the agent never became plan-active (no write path exists)',
    a.__plan === undefined, String(a.__plan));
}

console.log(`\nTALLY: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
