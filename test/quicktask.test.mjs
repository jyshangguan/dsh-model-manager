/**
 * Quick-task command suite for @darkbear9494/dsh-model-manager (0.10.0).
 *
 * The feature under test: `/quicktask` switches the session to the execution
 * role as a STICKY MODE (0.10.0) — no longer a one-turn command. The message
 * carrying the gesture runs on the execution tier, and every later top-level
 * turn of that session does too, until the mode is turned off (the composer
 * mode button, or `/quicktask off`). A composer-picked model is handed back
 * when the mode ENDS, not at the end of its first turn.
 *
 * The mode machinery is the shared turn-command path, so this suite pins the
 * quick-task specifics on top of the same four halves:
 *
 *   - the pure helpers: `normalizeQuickTaskCommand` (config grammar, same
 *     shared normalizer as read-image) and `commandGestureInMessages` (the
 *     generic gesture scanner; `readImageGestureInMessages` is its 0.7.0
 *     alias export);
 *   - the COMMAND path: a real harness command registered through the
 *     `commands` service WITHOUT attachment support — the executor refuses
 *     an invocation carrying attachments before dispatch, and the handler
 *     defends the same contract defensively. A line with text latches the
 *     mode and forwards ONE frozen user message (token included, so the
 *     claim-boundary scan still sees the gesture) via `agent.followup()`; a
 *     BARE invocation latches without forwarding anything; `/quicktask off`
 *     exits the mode, forwards nothing and restores a remembered pick.
 *   - the STICKY MODE: `agent/inbox/claimed` latches the mode and selects
 *     execution through `agent.model.select()` (DSH 0.2.x);
 *     `agent/pre-step` keeps execution for every later step and turn while
 *     the mode is latched; `agent/request` records role `execution`, trigger
 *     `mode:quick`;
 *   - the LEGACY 0.1.x path: no selection surface, so the pre-step batch
 *     latches the mode via `payload.turn` and `agent/request` rewrites the
 *     resolved route onto the execution role while the mode is latched.
 *
 * Quick-task-specific corners this suite adds over the read-image suite:
 * a message carrying BOTH gestures binds read-image (the image can only be
 * served by a vision-capable model) while the mode latches behind it, only a
 * bare `off` on the gesture's line exits (`/quicktask remind me to turn it
 * off` is a message), switching to `/hardtask` REPLACES the mode, and a
 * config that points two commands at one name resolves first-wins with a
 * warning.
 *
 * Run: node test/quicktask.test.mjs   (or: npm test)
 */
import { PLUGIN } from './paths.mjs';

const plugin = await import(PLUGIN);
const {
  readConfig, normalizeQuickTaskCommand, normalizeReadImageCommand,
  commandGestureInMessages, readImageGestureInMessages, DEFAULT_QUICK_TASK_COMMAND,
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
// Role routing still applies over it; a sticky mode hands it back when the
// mode ENDS, and the next plain turn then routes `main` again.
const COMPOSER = { provider: 'user-picked', model: 'composer-choice' };
// An admitted image attachment block (read-image territory, not quick-task).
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
console.log('--- A. strategy.quickTaskCommand configuration ---');
// ===========================================================================
{
  eq('A1  DEFAULT_QUICK_TASK_COMMAND is exported as "quicktask"',
    DEFAULT_QUICK_TASK_COMMAND, 'quicktask');
  eq('A2  an absent quickTaskCommand takes the built-in default',
    readConfig({}).strategy.quickTaskCommand, 'quicktask');
  eq('A3  an explicit "" disables the command',
    readConfig({ strategy: { quickTaskCommand: '' } }).strategy.quickTaskCommand, '');
  eq('A4  a mixed-case name is trimmed and lowercased',
    readConfig({ strategy: { quickTaskCommand: '  Quick-Task  ' } }).strategy.quickTaskCommand, 'quick-task');
  eq('A5  an underscore name is refused (kebab grammar)',
    readConfig({ strategy: { quickTaskCommand: 'quick_task' } }).strategy.quickTaskCommand, '');
  check('A6  a valid rename adds no warning',
    readConfig({ strategy: { quickTaskCommand: 'fast' } }).warnings.length === 0);
  check('A7  disabling with "" adds no warning',
    readConfig({ strategy: { quickTaskCommand: '' } }).warnings.length === 0);
  {
    const warnings = readConfig({ strategy: { quickTaskCommand: 'quick_task' } }).warnings;
    check('A8  the invalid name warns naming strategy.quickTaskCommand',
      warnings.length === 1 && warnings[0].includes('strategy.quickTaskCommand')
        && warnings[0].includes('quick_task') && warnings[0].includes('disabled'),
      JSON.stringify(warnings));
  }
  eq('A9  a volatile ref is unwrapped',
    readConfig({ strategy: { get: () => ({ quickTaskCommand: 'fast' }) } }).strategy.quickTaskCommand, 'fast');
  eq('A10 malformed values take the default, never disable silently',
    [normalizeQuickTaskCommand(undefined), normalizeQuickTaskCommand(null),
      normalizeQuickTaskCommand(42), normalizeQuickTaskCommand({}), normalizeQuickTaskCommand(['quicktask'])],
    ['quicktask', 'quicktask', 'quicktask', 'quicktask', 'quicktask']);
  eq('A11 explicit emptiness is honoured',
    [normalizeQuickTaskCommand('', []), normalizeQuickTaskCommand('   ', [])], ['', '']);
  eq('A12 trimming and lowercasing apply',
    normalizeQuickTaskCommand('  Quick-Task  '), 'quick-task');
  {
    const warnings = [];
    eq('A13 non-kebab names disable the command',
      [normalizeQuickTaskCommand('quick_task', warnings), normalizeQuickTaskCommand('quick task', warnings),
        normalizeQuickTaskCommand('-bad', warnings), normalizeQuickTaskCommand('bad-', warnings),
        normalizeQuickTaskCommand('a/b', warnings)],
      ['', '', '', '', '']);
    check('A14 every refusal warned once',
      warnings.length === 5 && warnings.every((w) => w.includes('not a lowercase kebab-case name')),
      JSON.stringify(warnings));
  }
  eq('A15 a name starting with a digit is refused',
    normalizeQuickTaskCommand('1quick', []), '');
  check('A16 the shared normalizer keeps read-image grammar intact',
    normalizeReadImageCommand('Read-Image', []) === 'read-image'
      && normalizeReadImageCommand('read_image', []) === ''
      && normalizeReadImageCommand(undefined) === 'readimage');
  check('A17 commandGestureInMessages is the 0.7.0 alias export',
    commandGestureInMessages === readImageGestureInMessages);
  eq('A18 a schema-validated empty config defaults to "quicktask"',
    readConfig(new plugin.Config({})).strategy.quickTaskCommand, 'quicktask');
  check('A19 the schema rejects a non-string quickTaskCommand',
    throws(() => new plugin.Config({ strategy: { quickTaskCommand: 42 } })), 'the schema accepted a number');
  check('A20 an unknown strategy key still warns (the new key is known)',
    !readConfig({ strategy: { quickTaskCommand: 'fast', surprise: 1 } }).warnings
      .some((w) => w.includes('quickTaskCommand')), 'the new key itself warned');
}

// ===========================================================================
console.log('\n--- B. the pure gesture scanner (commandGestureInMessages) ---');
// ===========================================================================
{
  eq('B1  a bare /quicktask gesture is found',
    commandGestureInMessages([userText('/quicktask')], 'quicktask'), true);
  eq('B2  the gesture inside a sentence is found',
    commandGestureInMessages([userText('please /quicktask rename the variable')], 'quicktask'), true);
  eq('B3  the gesture after a newline is found',
    commandGestureInMessages([userText('\t/quicktask\n')], 'quicktask'), true);
  eq('B4  a renamed command is found under its new name',
    commandGestureInMessages([userText('/fast look')], 'fast'), true);
  eq('B5  an empty command name never matches',
    commandGestureInMessages([userText('/quicktask')], ''), false);
  eq('B6  a non-string command never matches',
    [commandGestureInMessages([userText('/quicktask')], undefined),
      commandGestureInMessages([userText('/quicktask')], 42)], [false, false]);
  eq('B7  a file path is not a gesture',
    commandGestureInMessages([userText('run /usr/bin/env now')], 'quicktask'), false);
  eq('B8  a/quicktask is not a gesture (the slash needs a word boundary before it)',
    commandGestureInMessages([userText('see a/quicktask here')], 'quicktask'), false);
  eq('B9  a trailing comma does not extend the token',
    commandGestureInMessages([userText('see /quicktask, then stop')], 'quicktask'), false);
  eq('B10 fractions never match',
    commandGestureInMessages([userText('about 1/2 of the work')], 'quicktask'), false);
  eq('B11 longer or hyphenated variants do not match',
    [commandGestureInMessages([userText('/quicktasks look')], 'quicktask'),
      commandGestureInMessages([userText('/quick-task look')], 'quicktask'),
      commandGestureInMessages([userText('/quicktask look')], 'fast')],
    [false, false, false]);
  eq('B12 the gesture is case-sensitive like the harness grammar',
    commandGestureInMessages([userText('/QuickTask look')], 'quicktask'), false);
  eq('B13 non-user sources cannot forge the gesture',
    [commandGestureInMessages([{ source: { kind: 'skill-invocation', name: 'quicktask' } }], 'quicktask'),
      commandGestureInMessages([{ source: { kind: 'model' }, content: [{ type: 'text', text: '/quicktask' }] }], 'quicktask'),
      commandGestureInMessages([{ source: { kind: 'tool' }, content: [{ type: 'text', text: '/quicktask' }] }], 'quicktask'),
      commandGestureInMessages([{ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '/quicktask' }] }], 'quicktask')],
    [false, false, false, false]);
  eq('B14 hostile shapes are inert, never a throw',
    [commandGestureInMessages(null, 'quicktask'), commandGestureInMessages(undefined, 'quicktask'),
      commandGestureInMessages('not-an-array', 'quicktask'),
      commandGestureInMessages([null, 7, 'x', { source: null }, { source: 42 }], 'quicktask'),
      commandGestureInMessages([{ source: { kind: 'user' }, content: [null, 'x', { type: 'text' }, { type: 'text', text: null }] }], 'quicktask')],
    [false, false, false, false, false]);
  eq('B15 a nested garbage batch still finds the real gesture',
    commandGestureInMessages([null, { source: { kind: 'user' }, content: [42, { type: 'text', text: ' /quicktask ' }] }], 'quicktask'),
    true);
}

// ===========================================================================
console.log('\n--- C. command registration and the forwarding handler ---');
// ===========================================================================
{
  const h = harness(config());
  const def = h.command('quicktask');
  check('C1  apply registers a command named "quicktask"', def !== undefined,
    h.commands.map((entry) => entry.definition.name).join(',') || '(none)');
  check('C2  the command declares NO attachment support (the executor refuses them)',
    def?.input?.attachments !== true, JSON.stringify(def?.input));
  check('C3  the command declares a non-empty input hint',
    typeof def?.input?.hint === 'string' && def.input.hint.trim() !== '', JSON.stringify(def?.input));
  check('C4  the command exposes a handler function', typeof def?.handler === 'function');
  check('C5  the command carries a non-empty description',
    typeof def?.description === 'string' && def.description.trim() !== '');
  check('C6  exactly one live command is named "quicktask" (the /readimage sibling registers too)',
    h.commands.filter((entry) => entry.definition.name === 'quicktask' && !entry.disposed).length === 1,
    h.commands.map((entry) => entry.definition.name).join(','));
  check('C6b the registration log describes a sticky mode switch',
    h.logs.some(([level, message]) => level === 'info'
      && message.includes('registered the /quicktask command — switches the session to the execution role'
        + ' until the mode is turned off')),
    h.logs.map(([, m]) => m).join(' | '));
}

{
  // The happy path: ONE frozen user message, token included, no attachments.
  const h = harness(config());
  const a = h.add(modelAgent('c7'));
  const result = h.command('quicktask').handler({ agent: a, rawInput: ' rename this variable', attachments: [], signal: undefined });
  eq('C7  a task returns success', result, { kind: 'success' });
  check('C8  exactly one message was forwarded', a.forwarded.length === 1, `${a.forwarded.length} messages`);
  const msg = a.forwarded[0];
  eq('C9  the forwarded message is a user message', msg?.role, 'user');
  eq('C10 the forwarded source is a direct user source', msg?.source, { kind: 'user' });
  check('C11 the forwarded id is a fresh UUID',
    typeof msg?.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(msg.id),
    String(msg?.id));
  eq('C12 the text block rebuilds the original line, token included',
    msg?.content?.[0], { type: 'text', text: '/quicktask rename this variable' });
  check('C13 the message, source, content and text block are frozen',
    Object.isFrozen(msg) && Object.isFrozen(msg.source) && Object.isFrozen(msg.content) && Object.isFrozen(msg.content[0]));
  // A second invocation must mint a different identity.
  h.command('quicktask').handler({ agent: a, rawInput: ' again', attachments: [] });
  check('C14 a second forwarded message gets a different UUID', a.forwarded[1]?.id !== msg?.id);
  eq('C15 the second line keeps its own raw input verbatim',
    a.forwarded[1]?.content?.[0]?.text, '/quicktask again');
}

{
  // Bare command: it LATCHES the mode and forwards nothing; attachments are
  // still refused outright, because quick-task stays text only.
  const h = harness(config());
  const a = h.add(modelAgent('c16'));
  const bare = h.command('quicktask').handler({ agent: a, rawInput: '   ', attachments: [] });
  eq('C16 a whitespace-only bare command latches the mode and succeeds', bare, { kind: 'success' });
  check('C16b the bare latch forwards no message', a.forwarded.length === 0, `${a.forwarded.length} messages`);
  check('C16c the bare latch is logged as a mode switch',
    h.logs.some(([level, message]) => level === 'info' && message.includes('latched the quick mode')),
    h.logs.map(([, m]) => m).join(' | '));
  h.claim(a, userText('now the actual task'), 1);
  routeEq('C16d the next turn runs on the execution role the bare latch switched to', a.current, EXEC);
  const bareWithImage = h.command('quicktask').handler({ agent: a, rawInput: '   ', attachments: [IMG] });
  check('C17 an attachment makes even a bare invocation a text-only refusal',
    bareWithImage?.kind === 'error' && typeof bareWithImage.text === 'string'
      && bareWithImage.text.includes('text only'),
    JSON.stringify(bareWithImage));
  check('C17b the refused bare attachment forwarded nothing', a.forwarded.length === 0);
  const withImage = h.command('quicktask').handler({ agent: a, rawInput: 'look', attachments: [IMG] });
  check('C18 attachments are refused: quick-task is text only',
    withImage?.kind === 'error' && typeof withImage.text === 'string' && withImage.text.includes('text only'),
    JSON.stringify(withImage));
  check('C19 the refused attachment forwards nothing', a.forwarded.length === 0);
  // A non-string rawInput behaves as empty — which now LATCHES, never errors.
  const b = h.add(modelAgent('c20'));
  const nonString = h.command('quicktask').handler({ agent: b, rawInput: 42, attachments: [] });
  eq('C20 a non-string rawInput behaves as empty and latches the mode', nonString, { kind: 'success' });
  check('C20b the non-string latch forwards nothing', b.forwarded.length === 0);
  h.claim(b, userText('after the non-string latch'), 1);
  routeEq('C20c the non-string latch switched the mode too', b.current, EXEC);
}

{
  // The `off` grammar (0.10.0): only the bare word on the gesture's own line
  // exits the mode; it forwards nothing, is case-insensitive, is idempotent,
  // and works even when the manager could not otherwise route.
  const h = harness(config());
  const a = h.add(modelAgent('c28', { current: { ...COMPOSER } }));
  h.claim(a, userText('/quicktask rename this'), 1);
  routeEq('C28 the gesture latches quick before any message runs', a.current, EXEC);
  const off = h.command('quicktask').handler({ agent: a, rawInput: ' OFF ', attachments: [] });
  eq('C29 `/quicktask off` exits the mode and answers success', off, { kind: 'success' });
  check('C29b off forwards nothing', a.forwarded.length === 0, `${a.forwarded.length} messages`);
  eq('C30 off hands the remembered composer pick back at mode exit', a.selections.at(-1), COMPOSER);
  check('C30b the mode exit is logged',
    h.logs.some(([level, message]) => level === 'info'
      && message.includes('turned the quick mode off for')), h.logs.map(([, m]) => m).join(' | '));
  const again = h.command('quicktask').handler({ agent: a, rawInput: 'off', attachments: [] });
  eq('C30c off is idempotent: exiting a mode that is not on still succeeds', again, { kind: 'success' });
  check('C30d the idempotent off restored nothing more',
    a.selections.filter((s) => s.provider === COMPOSER.provider).length === 1, JSON.stringify(a.selections));
  h.claim(a, userText('plain after the exit'), 2);
  routeEq('C31 the turn after the exit routes main again', a.current, MAIN);
  // A sentence carrying the word `off` is a MESSAGE, not an exit.
  const sentence = h.command('quicktask').handler({ agent: a, rawInput: ' remind me to turn it off', attachments: [] });
  eq('C32 a sentence carrying the word off forwards a message instead of exiting', sentence, { kind: 'success' });
  check('C32b the sentence forwarded exactly one message', a.forwarded.length === 1, `${a.forwarded.length} messages`);
  h.claim(a, a.forwarded[0], 3);
  routeEq('C32c the sentence latched the mode again rather than exiting it', a.current, EXEC);
  // off works with the manager disabled, advisory, or the role empty: the
  // switch itself must still register even when nothing can be routed.
  const disabled = harness({ ...config(), enabled: false });
  const d = disabled.add(modelAgent('c33'));
  eq('C33 off works while the manager is disabled',
    disabled.command('quicktask').handler({ agent: d, rawInput: ' off', attachments: [] }), { kind: 'success' });
  check('C33b a bare latch is still refused while disabled',
    disabled.command('quicktask').handler({ agent: d, rawInput: '', attachments: [] })?.kind === 'error');
  const advisory = harness(config({ mode: 'advisory' }));
  const adv = advisory.add(modelAgent('c34'));
  eq('C34 off works in advisory mode',
    advisory.command('quicktask').handler({ agent: adv, rawInput: 'off', attachments: [] }), { kind: 'success' });
  const empty = harness(config({}, { execution: { models: [] } }));
  const e = empty.add(modelAgent('c35'));
  eq('C35 off works with an empty execution role',
    empty.command('quicktask').handler({ agent: e, rawInput: 'off', attachments: [] }), { kind: 'success' });
  check('C35b a bare latch is refused while the execution role is empty',
    empty.command('quicktask').handler({ agent: e, rawInput: '  ', attachments: [] })?.kind === 'error');
}

{
  // Every refusal path: an error result, never a throw, nothing forwarded.
  const refuse = (label, raw, invocation, fragment) => {
    const h = harness(raw);
    const a = h.add(modelAgent('refusal'));
    let result;
    let thrown;
    try { result = h.command('quicktask').handler(invocation(a)); } catch (error) { thrown = error; }
    check(label, thrown === undefined && result?.kind === 'error'
      && typeof result.text === 'string' && result.text.includes(fragment) && a.forwarded.length === 0,
      thrown?.message ?? JSON.stringify(result));
  };
  refuse('C21 a disabled manager refuses the command', { ...config(), enabled: false },
    (a) => ({ agent: a, rawInput: 'look', attachments: [] }), 'disabled');
  refuse('C22 advisory mode refuses the command', config({ mode: 'advisory' }),
    (a) => ({ agent: a, rawInput: 'look', attachments: [] }), 'advisory');
  refuse('C23 zero execution models refuse the command',
    config({}, { execution: { models: [] } }),
    (a) => ({ agent: a, rawInput: 'look', attachments: [] }), 'no execution model');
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
  check('D1  the boot registration is "quicktask"', h.command('quicktask') !== undefined);
  const before = h.commands.find((entry) => entry.definition.name === 'quicktask');
  raw.strategy.quickTaskCommand = 'fast';
  h.emit('loader/volatile-update');
  check('D2  the rename disposes the old registration', before?.disposed === true);
  check('D3  the rename registers the new name', h.command('fast') !== undefined,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  check('D4  the old name is no longer live', h.command('quicktask') === undefined);
  // The gesture scan follows the live config name too.
  const renamed = h.add(modelAgent('d5'));
  h.claim(renamed, userText('/fast rename the variable'), 1);
  routeEq('D5  the renamed gesture routes execution', renamed.current, EXEC);
  const stale = h.add(modelAgent('d6'));
  h.claim(stale, userText('/quicktask rename the variable'), 1);
  routeEq('D6  the old gesture no longer binds after the rename', stale.current, MAIN);
}

{
  // The disabling "" disposes the registration and registers nothing.
  const raw = config();
  const h = harness(raw);
  const before = h.commands.find((entry) => entry.definition.name === 'quicktask');
  raw.strategy.quickTaskCommand = '';
  h.emit('loader/volatile-update');
  check('D7  the disabling save disposes the registration', before?.disposed === true);
  check('D8  no live registration remains under the disabled name',
    h.command('quicktask') === undefined,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  const a = h.add(modelAgent('d9'));
  h.claim(a, userText('/quicktask rename this'), 1);
  routeEq('D9  the gesture is inert once the command is disabled', a.current, MAIN);
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Quick-task command:'));
  check('D10 routes reports the disabled state after the save',
    line !== undefined && line.includes('(disabled)'), line ?? '(none)');
}

{
  // An invalid name on a save warns and disables, exactly like at boot.
  const raw = config();
  const h = harness(raw);
  raw.strategy.quickTaskCommand = 'Bad_Name';
  h.emit('loader/volatile-update');
  check('D11 the invalid save logs the kebab-grammar warning',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('strategy.quickTaskCommand')
      && message.includes('not a lowercase kebab-case name')),
    h.logs.map(([, m]) => m).join(' | '));
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Quick-task command:'));
  check('D12 routes reports the disabled state for the invalid name',
    line !== undefined && line.includes('(disabled)'), line ?? '(none)');
}

{
  // A name colliding with the read-image command resolves first-wins: the
  // registry itself would only shadow, so the manager refuses the duplicate.
  const raw = config();
  const h = harness(raw);
  check('D13 both commands boot under their own names',
    h.command('quicktask') !== undefined && h.command('readimage') !== undefined);
  raw.strategy.quickTaskCommand = 'readimage';
  h.emit('loader/volatile-update');
  check('D14 the colliding save leaves read-image registered', h.command('readimage') !== undefined);
  check('D15 the colliding save registers no second "readimage"',
    h.commands.filter((entry) => entry.definition.name === 'readimage' && !entry.disposed).length === 1,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  check('D16 the collision is warned, naming the losing key',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('strategy.quickTaskCommand')
      && message.includes('quick-task')),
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
  const line = routes.split('\n').find((l) => l.startsWith('Quick-task command:'));
  check('D19 routes names the collision, not a missing commands service',
    line !== undefined && line.includes('collides with the read-image command') && line.includes('routes vision'),
    line ?? '(none)');
}

{
  // The REVERSE collision: read-image pointing at the quick-task name. The
  // earlier command still wins, so /quicktask becomes an attachment-accepting
  // vision command and the quick-task command is the one skipped.
  const raw = config();
  const h = harness(raw);
  raw.strategy.readImageCommand = 'quicktask';
  h.emit('loader/volatile-update');
  check('D20 the reverse collision registers read-image under the shared name',
    h.command('quicktask')?.input?.attachments === true,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  check('D21 the reverse collision is warned for the quick-task key',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('strategy.quickTaskCommand')),
    h.logs.map(([, m]) => m).join(' | '));
  const a = h.add(modelAgent('d22'));
  h.claim(a, userText('/quicktask read this'), 1);
  routeEq('D22 the shared token binds read-image even in the reverse collision', a.current, VISION);
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Quick-task command:'));
  check('D23 routes explains the reverse collision too',
    line !== undefined && line.includes('collides with the read-image command'), line ?? '(none)');
}

// ===========================================================================
console.log('\n--- E. the sticky execution mode (DSH 0.2.x selection transport) ---');
// ===========================================================================
{
  // The full lifecycle: claim -> model.current read -> pre-step -> request,
  // through a tool-loop step and into the next plain turn — which STAYS on the
  // execution role, because the mode is latched until it is turned off.
  const h = harness(config());
  const a = h.add(modelAgent('e3'));
  h.claim(a, userText('/quicktask what does this error mean?'), 1);
  eq('E3  the claimed gesture selects the execution route', a.selections.at(-1), EXEC);
  routeEq('E4  model.current() reads execution after the claim', a.model.current(), EXEC);
  await h.preStep(a, [userText('/quicktask what does this error mean?')], { turn: 1, step: 1 });
  check('E5  the first pre-step does not reselect the same route', a.selections.length === 1, `${a.selections.length} selections`);
  const fixed = { ...EXEC };
  const out = await h.request(a, fixed, 1, 1);
  check('E6  the request returns the step-fixed route by identity', out === fixed);
  routeEq('E7  the commanded request rides execution', out, EXEC);
  // A tool-loop step of the SAME turn: no new claim, still execution.
  await h.preStep(a, [], { turn: 1, step: 2 });
  routeEq('E8  a later step of the commanded turn keeps execution', a.model.current(), EXEC);
  check('E9  the later step does not reselect', a.selections.length === 1);
  await h.request(a, { ...EXEC }, 1, 2);
  // Usage and trigger are recorded for the commanded turn.
  const usage = await h.tool().execute({ action: 'usage' });
  check('E10 usage records the execution role for the commanded turn',
    usage.includes('execution  pku-corpus/execution-tier') && usage.includes('2 req'), usage);
  check('E11 the selection log names the execution role and the mode trigger',
    h.logs.some(([level, message]) => level === 'info' && message.includes('(execution)') && message.includes('mode:quick')),
    h.logs.map(([, m]) => m).join(' | '));
  const report = await h.tool().execute({ action: 'report' });
  check('E12 report prints the Quick/Hard mode block instead of a command block',
    report.includes('Quick/Hard mode:')
      && report.includes('→ quick (every turn on the execution role until turned off)')
      && !report.includes('Quick-task command:'), report.slice(0, 300));
  // The NEXT turn claiming a plain message stays on execution: the mode owns
  // every later turn, so nothing expires and nothing is handed back.
  const beforePlain = a.selections.length;
  h.claim(a, userText('thanks, now design the fix'), 2);
  routeEq('E13 the next plain turn stays on the execution role while the mode is latched', a.model.current(), EXEC);
  check('E14 the latched plain turn does not reselect the same route',
    a.selections.length === beforePlain, `${beforePlain} -> ${a.selections.length}`);
  const plain = await h.request(a, { ...EXEC }, 2, 1);
  routeEq('E15 the latched plain request rides execution', plain, EXEC);
  const reportAfter = await h.tool().execute({ action: 'report' });
  check('E16 the mode block survives a plain turn (nothing expired)',
    reportAfter.includes('Quick/Hard mode:'), reportAfter.slice(0, 300));
  // `/quicktask off` ends the mode; the turn after the exit routes main again.
  const off = h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] });
  eq('E16b `/quicktask off` exits the mode and succeeds', off, { kind: 'success' });
  h.claim(a, userText('now back to the real work'), 3);
  eq('E16c the turn after the exit selects main again', a.selections.at(-1), MAIN);
  const reportExited = await h.tool().execute({ action: 'report' });
  check('E16d the report drops the mode block once the mode is off',
    !reportExited.includes('Quick/Hard mode:'), reportExited.slice(0, 300));
}

{
  // The pre-step seam latches the mode itself when the claim seam missed it.
  const h = harness(config());
  const a = h.add(modelAgent('e17'));
  await h.preStep(a, [userText('/quicktask rename this')], { turn: 1, step: 1 });
  routeEq('E17 a pre-step batch latches the mode without a claim', a.model.current(), EXEC);
  const out = await h.request(a, { ...EXEC }, 1, 1);
  routeEq('E18 the commanded request rides execution', out, EXEC);
  // A pre-step whose turn differs KEEPS the mode (the old turn-keyed override
  // expired here; a sticky mode does not).
  await h.preStep(a, [], { turn: 2, step: 1 });
  routeEq('E19 a different turn at pre-step stays on the execution role while latched', a.model.current(), EXEC);
  // The plain-text `off` gesture at the claim seam is the message-path exit.
  h.claim(a, userText('/quicktask off'), 2);
  const plain = await h.request(a, { ...MAIN }, 2, 1);
  routeEq('E20 the turn after the plain-text off rides main', plain, MAIN);
  routeEq('E20b the off message left main as the current route', a.current, MAIN);
}

{
  // Mid-turn steering (same turn number, no gesture) must NOT cancel execution.
  const h = harness(config());
  const a = h.add(modelAgent('e21'));
  h.claim(a, userText('/quicktask rename the variable'), 1);
  h.claim(a, userText('and also the test'), 1);
  routeEq('E21 a mid-turn steering message keeps execution', a.model.current(), EXEC);
  check('E22 the steering message does not reselect', a.selections.length === 1);
  await h.preStep(a, [userText('and also the test')], { turn: 1, step: 2 });
  routeEq('E23 a mid-turn pre-step keeps execution', a.model.current(), EXEC);
}

{
  // Two consecutive gesture turns stay on execution — the second latch keeps
  // the same mode — and the third plain turn does too, until `/quicktask off`.
  const h = harness(config());
  const a = h.add(modelAgent('e24'));
  h.claim(a, userText('/quicktask first question'), 1);
  h.claim(a, userText('/quicktask second question'), 2);
  routeEq('E24 a consecutive gesture turn stays on execution', a.model.current(), EXEC);
  check('E25 the consecutive gesture does not reselect the same route', a.selections.length === 1);
  h.claim(a, userText('now summarize'), 3);
  eq('E26 the plain turn after two latches stays on execution', a.selections.at(-1), EXEC);
  check('E26b the mode never churned the route (still one selection)', a.selections.length === 1);
  h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] });
  h.claim(a, userText('now really summarize'), 4);
  eq('E26c the turn after the mode exit selects main', a.selections.at(-1), MAIN);
}

{
  // A non-integer turn never binds: the override is keyed to a real turn number.
  const h = harness(config());
  const a = h.add(modelAgent('e27'));
  h.handlers.get('agent/inbox/claimed')({ agent: a, message: userText('/quicktask look'), turn: undefined });
  routeEq('E27 a claim with no turn number does not bind the override', a.model.current(), MAIN);
  await h.preStep(a, [userText('/quicktask look')], { turn: '1', step: 1 });
  routeEq('E28 a pre-step with a non-integer turn does not bind either', a.model.current(), MAIN);
}

{
  // A message carrying BOTH gestures binds read-image for its OWN turn — the
  // image is physically in the message and only a vision-capable model can
  // serve it — while the quick mode latches BEHIND it and resumes afterwards.
  const h = harness(config());
  const a = h.add(modelAgent('e29'));
  h.claim(a, userText('/readimage /quicktask what does this diagram say?'), 1);
  routeEq('E29 a both-gesture turn binds read-image (vision wins)', a.model.current(), VISION);
  await h.request(a, { ...VISION }, 1, 1);
  h.claim(a, userText('now the plain part'), 2);
  routeEq('E30 the quick mode latched behind the image turn resumes on the next plain turn',
    a.model.current(), EXEC);
  h.claim(a, userText('/quicktask and now the quick part'), 3);
  routeEq('E30b a later quick-task line keeps the same execution role', a.model.current(), EXEC);
  check('E30c the repeated gesture did not reselect the route',
    a.selections.filter((s) => s.model === EXEC.model).length === 1, JSON.stringify(a.selections));
}

{
  // A /readimage turn chaining into a /quicktask turn: the image command owns
  // its own turn, the mode latches behind it and resumes. The composer pick the
  // read-image override remembered is NOT handed back while a mode is latched
  // (there is no per-turn hand-back any more); a pick made DURING the mode is
  // the newest one, so that is what mode exit restores.
  const h = harness(config());
  const a = h.add(modelAgent('e31', { current: { ...COMPOSER } }));
  h.claim(a, userText('/readimage read this screenshot'), 1);
  routeEq('E31 the read-image turn forces vision over the pick', a.model.current(), VISION);
  await h.request(a, { ...VISION }, 1, 1);
  h.claim(a, userText('/quicktask now a quick question'), 2);
  eq('E32 the chained quick-task turn selects execution', a.selections.at(-1), EXEC);
  await h.request(a, { ...EXEC }, 2, 1);
  h.claim(a, userText('back to normal work'), 3);
  routeEq('E33 the plain turn stays on execution; no pick is handed back mid-mode', a.model.current(), EXEC);
  // A pick made during the mode outranks the earlier one: newest wins.
  a.current = { provider: 'user-picked', model: 'newer-choice' };
  h.claim(a, userText('and one quick follow-up'), 4);
  h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] });
  eq('E33b the newest pick made during the mode is restored at mode exit',
    a.selections.at(-1), { provider: 'user-picked', model: 'newer-choice' });
  check('E33c the pre-command pick was never restored (the newest pick wins)',
    !a.selections.some((s) => s.model === COMPOSER.model), JSON.stringify(a.selections));
  h.claim(a, userText('back to normal work, again'), 5);
  eq('E34 main routes the plain turn after the restore', a.selections.at(-1), MAIN);
}

{
  // A gesture with NO execution models never latches: there is no route to
  // switch to, and the report must not claim a session "runs on execution".
  // The handler and the cheat sheet gate on the same emptiness, so the gesture
  // is inert everywhere — not half-alive.
  const h = harness(config({}, { execution: { models: [] } }));
  const a = h.add(modelAgent('e35'));
  h.claim(a, userText('/quicktask rename this'), 1);
  routeEq('E35 an empty execution tier leaves the gesture inert (main applies)', a.current, MAIN);
  await h.preStep(a, [], { turn: 1, step: 1 });
  await h.request(a, { ...MAIN }, 1, 1);
  check('E36 no quick-task selection was recorded',
    !a.selections.some((s) => s.model === EXEC.model), JSON.stringify(a.selections));
  check('E36b the never-bind rule is logged, naming the missing role',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('no execution model is configured')
      && message.includes('quick mode is not entered')), h.logs.map(([, m]) => m).join(' | '));
  const report = await h.tool().execute({ action: 'report' });
  check('E37 the report claims no mode for the inert gesture',
    !report.includes('Quick-task command:') && !report.includes('Quick/Hard mode:'),
    report.split('\n').find((l) => l.includes('Quick')) ?? '(none)');
  // The read-image sibling keeps its own contract: vision falls back to
  // execution, so BOTH tiers empty is what makes it inert — a configured
  // execution tier alone still binds the read-image gesture.
  const h2 = harness(config({}, { vision: { models: [] } }));
  const b = h2.add(modelAgent('e38'));
  h2.claim(b, userText('/readimage look'), 1);
  routeEq('E38 read-image still binds through the vision→execution fallback', b.current, EXEC);
}

// ===========================================================================
console.log('\n--- F. a hand-picked composer model is restored at mode exit ---');
// ===========================================================================
{
  // The gesture turn forces execution past the hybrid gate and the mode keeps
  // every later turn there. `/quicktask off` hands the remembered pick BACK to
  // the UI, and the next plain turn routes main over it — a composer pick is
  // not a routing lock.
  const h = harness(config());
  const a = h.add(modelAgent('f1', { current: { ...COMPOSER } }));
  h.claim(a, userText('/quicktask rename this'), 1);
  eq('F1  the gesture turn forces execution even over a foreign pick', a.selections.at(-1), EXEC);
  routeEq('F2  the commanded turn rides execution', a.model.current(), EXEC);
  await h.request(a, { ...EXEC }, 1, 1);
  // While the mode is latched nothing is handed back: the pick waits for exit.
  h.claim(a, userText('back to work'), 2);
  routeEq('F2b a plain turn while latched keeps the execution role', a.model.current(), EXEC);
  check('F2c the latched turn hands nothing back mid-mode', a.selections.length === 1,
    JSON.stringify(a.selections));
  // The mode exit restores the pick; then main routes the plain turn.
  h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] });
  eq('F3  the mode exit restores the remembered composer pick', a.selections.at(-1), COMPOSER);
  h.claim(a, userText('back to work'), 3);
  eq('F4  the next plain turn routes main after handing the pick back', a.selections.at(-1), MAIN);
  routeEq('F4b main is the current route again', a.model.current(), MAIN);
  check('F5  the pick was restored, then main replaced it (three selections)',
    a.selections.length === 3 && a.selections[1].provider === COMPOSER.provider && a.selections[1].model === COMPOSER.model,
    JSON.stringify(a.selections));
  check('F6  the restore is logged at mode exit',
    h.logs.some(([level, message]) => level === 'info' && message.includes('restored the hand-picked user-picked/composer-choice')
      && message.includes('after the quick mode')),
    h.logs.map(([, m]) => m).join(' | '));
  check('F7  main is applied and logged; the old respected-hand-pick verdict is gone',
    h.logs.some(([level, message]) => level === 'info' && message.includes('selected pku-corpus/main-tier') && message.includes('(main)'))
      && !h.logs.some(([, message]) => message.includes('hand-picked model is respected under hybrid')),
    h.logs.map(([, m]) => m).join(' | '));
  // A further plain turn stays on main (the same route is not reselected).
  h.claim(a, userText('and another thing'), 4);
  routeEq('F8  a further plain turn stays on main', a.model.current(), MAIN);
  check('F9  no further selection was recorded', a.selections.length === 3);
  const out = await h.request(a, { ...MAIN }, 4, 1);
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
  // never the execution route the manager itself selected; the restore happens
  // once, at mode exit.
  const h = harness(config());
  const a = h.add(modelAgent('f13', { current: { ...COMPOSER } }));
  h.claim(a, userText('/quicktask first'), 1);
  h.claim(a, userText('/quicktask second'), 2);
  check('F13 the consecutive gesture turn does not reselect', a.selections.length === 1);
  h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] });
  eq('F14 the original pick (not execution) is restored at mode exit after two latches', a.selections[1], COMPOSER);
  h.claim(a, userText('done with the quick stuff'), 3);
  check('F15 three selections were recorded: execution, the restored pick, then main',
    a.selections.length === 3 && a.selections[0].model === EXEC.model
      && a.selections[1].model === COMPOSER.model && a.selections[2].model === MAIN.model,
    JSON.stringify(a.selections));
}

{
  // With no foreign pick there is nothing to restore: the mode still holds the
  // role, and the exit simply drops it.
  const h = harness(config());
  const a = h.add(modelAgent('f16'));
  h.claim(a, userText('/quicktask look'), 1);
  h.claim(a, userText('plain again'), 2);
  routeEq('F16 a default-driven session keeps execution while latched and restores nothing', a.model.current(), EXEC);
  h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] });
  check('F16b the exit recorded no restore selection', a.selections.length === 1,
    JSON.stringify(a.selections));
  h.claim(a, userText('plain again, after the exit'), 3);
  eq('F16c after the exit the plain turn selects main', a.selections.at(-1), MAIN);
  check('F17 no composer route appears in the selections',
    !a.selections.some((s) => s.provider === COMPOSER.provider), JSON.stringify(a.selections));
}

{
  // A composer pick made AFTER the latch is newer than the one remembered at
  // latch time: it becomes the pick the exit hands back, and the stale memory
  // is never restored.
  const h = harness(config());
  const a = h.add(modelAgent('f18', { current: { ...COMPOSER } }));
  h.claim(a, userText('/quicktask rename this'), 1);
  routeEq('F18 the commanded turn rides execution over the remembered pick', a.model.current(), EXEC);
  a.current = { provider: 'user-picked', model: 'newer-choice' };
  h.claim(a, userText('back to work'), 2);
  routeEq('F19 the latched turn keeps the execution role over the newer pick', a.model.current(), EXEC);
  h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] });
  eq('F20 the mode exit restores the NEWER pick, never the stale one',
    a.selections.at(-1), { provider: 'user-picked', model: 'newer-choice' });
  check('F20b the stale first pick was never selected back',
    !a.selections.some((s) => s.model === COMPOSER.model), JSON.stringify(a.selections));
  h.claim(a, userText('plain after the exit'), 3);
  check('F21 main applied over the newer pick at the next plain turn',
    h.logs.some(([level, message]) => level === 'info' && message.includes('selected pku-corpus/main-tier') && message.includes('(main)')),
    h.logs.map(([, m]) => m).join(' | '));
}

// ===========================================================================
console.log('\n--- G. precedence: plan mode and planning skills ---');
// ===========================================================================
{
  // Plan mode active + gesture: the latched mode outranks plan mode for the
  // session's turns; once the mode exits, plan mode applies again.
  const h = harness(config());
  const a = h.add(modelAgent('g1', { __plan: true }));
  h.claim(a, userText('/quicktask rename this'), 1);
  eq('G1  the gesture outranks plan mode for its own turn', a.selections.at(-1), EXEC);
  h.claim(a, userText('now design the fix'), 2);
  eq('G2  the next plain turn STAYS on execution (the mode outranks plan mode)', a.selections.at(-1), EXEC);
  h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] });
  h.claim(a, userText('now really design the fix'), 3);
  eq('G2b after the mode exits, plan mode routes planning again', a.selections.at(-1), PLAN);
}

{
  // A planning skill in the same pre-step batch + gesture: the latched mode
  // outranks the skill for every turn until it exits, and the skill (sticky
  // for the session) resumes afterwards.
  const h = harness(config());
  const a = h.add(modelAgent('g3'));
  await h.preStep(a, [userText('/grilling /quicktask answer quickly')], { turn: 1, step: 1 });
  routeEq('G3  the gesture outranks the planning skill for its own turn', a.model.current(), EXEC);
  const commanded = await h.request(a, { ...EXEC }, 1, 1);
  routeEq('G4  the commanded request rides execution', commanded, EXEC);
  await h.preStep(a, [userText('next question please')], { turn: 2, step: 1 });
  routeEq('G5  the next turn stays on execution (the mode outranks the skill)', a.model.current(), EXEC);
  // The report reads the last REQUEST's recorded trigger: while the mode is on
  // the trigger is `mode:quick`, so only the mode block prints.
  const reportLatched = await h.tool().execute({ action: 'report' });
  check('G6  the report shows the mode block and no command or skill block',
    reportLatched.includes('Quick/Hard mode:') && !reportLatched.includes('Quick-task command:')
      && !reportLatched.includes('Planning skill trigger:'), reportLatched.slice(0, 300));
  // Exit the mode, then let the skill's planning turn actually run.
  h.command('quicktask').handler({ agent: a, rawInput: ' off', attachments: [] });
  await h.preStep(a, [userText('next question please')], { turn: 3, step: 1 });
  routeEq('G6b after the mode exits the planning skill routes planning', a.model.current(), PLAN);
  await h.request(a, { ...PLAN }, 3, 1);
  const report = await h.tool().execute({ action: 'report' });
  check('G7  the report names the planning-skill trigger once the skill turn served',
    report.includes('Planning skill trigger:') && report.includes('→ grilling'), report.slice(0, 300));
  check('G7b the command trigger block is gone once the skill turn served',
    !report.includes('Quick-task command:'), report.split('\n').find((l) => l.includes('Quick-task')) ?? '(none)');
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
  h.claim(child, userText('/quicktask do this'), 2);
  routeEq('H1  a child gesture does not bind execution (empty label -> execution inheritance)',
    child.model.current(), EXEC);
  await h.preStep(child, [userText('/quicktask do this')], { turn: 2, step: 1 });
  routeEq('H2  a child pre-step gesture stays label-driven', child.model.current(), EXEC);
  const out = await h.request(child, { ...EXEC }, 2, 1);
  routeEq('H3  the child request rides execution by label, not by gesture', out, EXEC);
  // The parent is unaffected by the child's gesture.
  h.claim(parent, userText('plain parent question'), 1);
  routeEq('H4  the parent still routes main', parent.model.current(), MAIN);
  // The child recorded no mode (and no command trigger): only top-level human
  // input may latch a session mode.
  const report = await h.tool().execute({ action: 'report' });
  check('H5  the report has no Quick/Hard mode for the label-driven child',
    !report.includes('Quick/Hard mode:') && !report.includes('Quick-task command:'),
    report.split('\n').find((l) => l.includes('Quick')) ?? '(none)');
}

// ===========================================================================
console.log('\n--- I. the legacy 0.1.x request-rewrite transport ---');
// ===========================================================================
{
  // No selection surface: the claim seam is inert, the pre-step batch latches
  // the mode via payload.turn, and the request rewrites onto the execution
  // role for every turn while the mode is latched. A plain-text `off` at the
  // pre-step is the legacy exit.
  const h = harness(config(), { stateOf: { modelManagerSelection: { explicit: true } } });
  const a = h.add(requestAgent('i1'));
  h.claim(a, userText('/quicktask look'), 1);
  const beforeBind = await h.request(a, { ...COMPOSER }, 1, 1);
  routeEq('I1  the claim seam alone does not latch on a 0.1.x agent (main routes, not execution)', beforeBind, MAIN);
  await h.preStep(a, [userText('/quicktask rename this')], { turn: 1, step: 1 });
  const commanded = await h.request(a, { ...COMPOSER }, 1, 1);
  routeEq('I2  the commanded turn rewrites the explicit pick to execution', commanded, EXEC);
  const report = await h.tool().execute({ action: 'report' });
  check('I3  the rewrite is recorded as the quick-task mode application',
    report.includes('applied (quick-task mode)'), report.slice(0, 240));
  const after = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I4  the next 0.1 turn stays on execution while the mode is latched', after, EXEC);
  // The plain-text off gesture exits the mode at the pre-step seam.
  await h.preStep(a, [userText('/quicktask off')], { turn: 2, step: 1 });
  const afterEnd = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I5  the 0.1 turn after the mode exit routes main again', afterEnd, MAIN);
  const reportAfter = await h.tool().execute({ action: 'report' });
  check('I6  the plain turn after the exit is recorded as a normal application',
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
  await h.preStep(a, [userText('/quicktask rename this')], { turn: 1, step: 1 });
  const commanded = await h.request(a, { ...COMPOSER }, 1, 1);
  routeEq('I7  a durable explicit selection is bypassed for the latched turn', commanded, EXEC);
  const after = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I8  the durable pick does not veto the role while the mode is latched', after, EXEC);
  await h.preStep(a, [userText('/quicktask off')], { turn: 2, step: 1 });
  const afterExit = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I8b after the mode exits the durable pick no longer vetoes main', afterExit, MAIN);
}

{
  // Without an explicit selection the legacy path rewrites normally: execution
  // while the mode is latched, main once it exits.
  const h = harness(config());
  const a = h.add(requestAgent('i9'));
  await h.preStep(a, [userText('/quicktask look')], { turn: 1, step: 1 });
  const commanded = await h.request(a, { ...DEFAULT_ROUTE }, 1, 1);
  routeEq('I9  the commanded turn rewrites the default to execution', commanded, EXEC);
  const after = await h.request(a, { ...DEFAULT_ROUTE }, 2, 1);
  routeEq('I10 the latched turn rewrites the default to execution', after, EXEC);
  await h.preStep(a, [userText('/quicktask off')], { turn: 2, step: 1 });
  const afterExit = await h.request(a, { ...DEFAULT_ROUTE }, 2, 1);
  routeEq('I10b the turn after the exit rewrites the default to main', afterExit, MAIN);
}

// ===========================================================================
console.log('\n--- J. the model_manager surfaces and the cheat sheet ---');
// ===========================================================================
{
  const h = harness(config());
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Quick-task command:'));
  check('J1  routes prints a Quick-task command line', line !== undefined, routes.slice(0, 160));
  check('J2  routes names /quicktask and its registration when live',
    line !== undefined && line.includes('/quicktask') && line.includes('Registered as a real command'),
    line ?? '(none)');
  check('J2b routes describes the sticky mode and its exit',
    line !== undefined
      && line.includes('switches the session to the execution role: the message carrying it and every later message runs there until the mode is turned off')
      && line.includes('/quicktask off')
      && line.includes('a hand-picked composer model is restored when the mode ends'),
    line ?? '(none)');
  const readImageLine = routes.split('\n').find((l) => l.startsWith('Read-image command:'));
  check('J3  the read-image line still prints beside it',
    readImageLine !== undefined && readImageLine.includes('/readimage'), readImageLine ?? '(none)');
}

{
  const h = harness(config({ quickTaskCommand: '' }));
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Quick-task command:'));
  check('J4  routes reports the disabled state for ""',
    line !== undefined && line.includes('(disabled)'), line ?? '(none)');
}

{
  // No commands service in the composition: the gesture still routes, but the
  // command is NOT registered, and routes says so.
  const h = harness(config(), { commands: false });
  check('J5  no command is registered without the commands service', h.commands.length === 0);
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Quick-task command:'));
  check('J6  routes reports the NOT-registered variant',
    line !== undefined && line.includes('NOT registered (no commands service'), line ?? '(none)');
  const a = h.add(modelAgent('j7'));
  h.claim(a, userText('/quicktask look'), 1);
  routeEq('J7  the plain-text gesture still routes execution without the command', a.model.current(), EXEC);
}

{
  // The cheat sheet advertises the command when the execution tier has models.
  const h = harness(config());
  const sheet = h.cheatSheet();
  check('J8  the cheat sheet mentions /quicktask when execution has models',
    sheet.includes('/quicktask') && sheet.includes('execution'), sheet.slice(0, 260));
}

{
  const h = harness(config({ quickTaskCommand: '' }));
  check('J9  the cheat sheet omits /quicktask when the command is disabled',
    !h.cheatSheet().includes('/quicktask'), h.cheatSheet().slice(0, 200));
}

{
  const h = harness(config({}, { execution: { models: [] } }));
  check('J10 the cheat sheet omits /quicktask when the execution tier has no models',
    !h.cheatSheet().includes('/quicktask'), h.cheatSheet().slice(0, 200));
}

{
  // The handler refuses the command while disabled or advisory, so the sheet
  // must not advertise it either — no empty promises.
  const disabled = harness({ ...config(), enabled: false });
  check('J11 the cheat sheet omits /quicktask while the manager is disabled',
    !disabled.cheatSheet().includes('/quicktask'), disabled.cheatSheet().slice(0, 200));
  const advisory = harness(config({ mode: 'advisory' }));
  check('J12 the cheat sheet omits /quicktask while the manager is advisory',
    !advisory.cheatSheet().includes('/quicktask'), advisory.cheatSheet().slice(0, 200));
}

{
  // A plain turn leaves no command trigger block (and no mode, because no mode
  // was ever latched).
  const h = harness(config());
  const a = h.add(modelAgent('j13'));
  h.claim(a, userText('just a plain question'), 1);
  await h.request(a, { ...MAIN }, 1, 1);
  const report = await h.tool().execute({ action: 'report' });
  check('J13 report has no command trigger block or mode without a latched mode',
    !report.includes('Quick-task command:') && !report.includes('Quick/Hard mode:'),
    report.split('\n').find((l) => l.includes('Quick')) ?? '(none)');
}

// ===========================================================================
console.log('\n--- K. agent/disposed drops the mode cleanly ---');
// ===========================================================================
{
  // After dispose, a fresh gesture on a new agent with the SAME id re-latches
  // cleanly: no stale mode and no stale restore memory leak from the disposed
  // session.
  const h = harness(config());
  const first = h.add(modelAgent('k1', { current: { ...COMPOSER } }));
  h.claim(first, userText('/quicktask rename this'), 1);
  eq('K1  the first agent latches quick with the pick remembered', first.selections.at(-1), EXEC);
  h.emit('agent/disposed', { agent: first });
  // A fresh agent reusing the id, riding the deployment default (no pick).
  h.roster.splice(h.roster.indexOf(first), 1);
  const second = h.add(modelAgent('k1'));
  h.claim(second, userText('/quicktask rename that again'), 1);
  eq('K2  a fresh gesture on the reused id re-latches execution', second.selections.at(-1), EXEC);
  h.claim(second, userText('plain turn now'), 2);
  routeEq('K3  the latched turn stays on execution, not the disposed session\'s pick', second.model.current(), EXEC);
  h.command('quicktask').handler({ agent: second, rawInput: ' off', attachments: [] });
  check('K4  no stale composer restore leaked into the new agent',
    !second.selections.some((s) => s.provider === COMPOSER.provider), JSON.stringify(second.selections));
  h.claim(second, userText('plain after the exit'), 3);
  check('K5  exactly two selections were recorded on the new agent (execution, then main)',
    second.selections.length === 2 && second.selections.at(-1).model === MAIN.model,
    JSON.stringify(second.selections));
}

{
  // Durable state: a restarted process re-latches the session's mode from the
  // `modelManagerMode` projection on the next routing decision. There is no
  // pre-restart pick to hand back, so the mode carries no restore memory.
  const h = harness(config());
  const a = h.add(modelAgent('k6', {
    session: { header: {}, events: [ev('model-manager/mode', { mode: 'quick' })] },
  }));
  h.claim(a, userText('after a restart'), 1);
  eq('K6  a restarted process re-latches quick on the next routing decision', a.selections.at(-1), EXEC);
  check('K7  the lazy re-latch is logged',
    h.logs.some(([level, message]) => level === 'info' && message.includes('re-latched the quick mode')),
    h.logs.map(([, m]) => m).join(' | '));
  // The live map is the report's truth, so even a re-latched session that has
  // not routed a request yet still appears.
  const report = await h.tool().execute({ action: 'report' });
  check('K8  the report lists the re-latched mode',
    report.includes('Quick/Hard mode:') && report.includes('→ quick'), report.slice(0, 300));
}

console.log(`\nTALLY: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
