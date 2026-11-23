/**
 * Read-image command suite for @darkbear9494/dsh-model-manager (0.7.0).
 *
 * The feature under test: `/readimage` puts ONE turn on the vision role. Unlike
 * a planning skill — which escalates a session for its whole life — this is
 * per-message intent: the turn carrying the gesture runs on the vision tier,
 * every later step of that same turn stays there (tool loop), and the next
 * message without the gesture routes normally again. Four halves must agree:
 *
 *   - the pure helpers: `normalizeReadImageCommand` (config grammar) and
 *     `readImageGestureInMessages` (the harness's own `/name` gesture grammar,
 *     byte-identical to dsh-tool-skill's SKILL_GESTURE);
 *   - the COMMAND path: a real harness command registered through the `commands`
 *     service with `input.attachments: true`, because the ordinary prompt path
 *     refuses images while a text-only model is selected BEFORE any routing hook
 *     runs. The handler forwards ONE frozen user message (token included, so the
 *     claim-boundary scan still sees the gesture) via `agent.followup()`;
 *   - the TURN-KEYED override: `agent/inbox/claimed` binds the override to the
 *     turn number that owns the gesture and selects vision through
 *     `agent.model.select()` (DSH 0.2.x); `agent/pre-step` (registered PREPENDED)
 *     keeps vision for every later step of that turn, binds the gesture itself
 *     if the claim seam missed it, and ends the override when a DIFFERENT turn
 *     arrives — handing a remembered composer pick back. `agent/request` is
 *     observe-only on 0.2.x and records role `vision`, trigger `command:readimage`;
 *   - the LEGACY 0.1.x path: no selection surface, so the pre-step batch binds
 *     via `payload.turn` and `agent/request` rewrites the resolved route for the
 *     commanded turn only; a composer pick never vetoes role routing, so the
 *     turn after the command routes `main` again.
 *
 * The mock context mirrors the seams read out of the install: the loop claims a
 * step's input (`agent/inbox/claimed`, payload `{ agent, message, turn }`), then
 * reads `agent.model.current()`, then dispatches `agent/pre-step` with
 * `{ agent, messages, turn, step, signal }` and a `{ kind: 'enter', messages }`
 * decision, then `agent/request`. The `sessionProjections` mock folds
 * `session.events` through the definitions the plugin itself registers, so the
 * durable explicit-selection signal is observable without a second process. The
 * `commands` mock captures `{ definition, dispose }` registrations; the
 * `systemPrompt` mock captures sections so the cheat sheet can be read back.
 *
 * Run: node test/readimage.test.mjs   (or: npm test)
 */
import { readFileSync } from 'node:fs';

import { PLUGIN, dshFile } from './paths.mjs';

const plugin = await import(PLUGIN);
const { readConfig, normalizeReadImageCommand, readImageGestureInMessages, DEFAULT_READ_IMAGE_COMMAND } = plugin;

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
// mock world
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
// Role routing still applies over it; the command hands it back to the UI after
// its one turn, and the next plain turn then routes `main` again.
const COMPOSER = { provider: 'user-picked', model: 'composer-choice' };
// An admitted image attachment block, forwarded unchanged by the handler.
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
 * @param options.projections - `false` removes the sessionProjections service.
 * @param options.commands - `false` removes the commands service.
 * @param options.stateOf - per-key answers that override the folded state.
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
  if (options.projections !== false) {
    services.sessionProjections = {
      register: (definition) => { registered.set(definition.key, definition); return () => {}; },
      stateOf: (session, key) => {
        const definition = registered.get(key);
        // A key the registry never received answers undefined, per its contract.
        if (definition === undefined) return undefined;
        if (options.stateOf !== undefined && Object.hasOwn(options.stateOf, key)) return options.stateOf[key];
        let state = definition.init(session, 0);
        for (const event of Array.isArray(session?.events) ? session.events : []) {
          state = definition.apply(state, event);
        }
        return state;
      },
    };
  }
  const ctx = {
    logger: () => ({
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      error: (message) => logs.push(['error', message]),
    }),
    get: (name) => services[name],
    // Capture the registration options: the pre-step listener's `prepend` is
    // the difference between seeing the harness's skill injections and not.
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
console.log('--- A. strategy.readImageCommand configuration ---');
// ===========================================================================
{
  eq('A1  DEFAULT_READ_IMAGE_COMMAND is exported as "readimage"', DEFAULT_READ_IMAGE_COMMAND, 'readimage');
  eq('A2  an absent readImageCommand takes the built-in default',
    readConfig({}).strategy.readImageCommand, 'readimage');
  eq('A3  an explicit "" is honoured and disables the command',
    readConfig({ strategy: { readImageCommand: '' } }).strategy.readImageCommand, '');
  eq('A4  a custom name is trimmed and lowercased',
    readConfig({ strategy: { readImageCommand: '  SEE-Image  ' } }).strategy.readImageCommand, 'see-image');
  eq('A5  an invalid kebab name disables the command',
    readConfig({ strategy: { readImageCommand: 'read_image' } }).strategy.readImageCommand, '');
  // The key is a known strategy key: neither a valid nor a disabling value may
  // produce an unknown-key warning; only the invalid name warns.
  eq('A6  a configured name produces no warning at all',
    readConfig({ strategy: { readImageCommand: 'see-image' } }).warnings, []);
  eq('A7  the disabling "" produces no warning at all',
    readConfig({ strategy: { readImageCommand: '' } }).warnings, []);
  {
    const warnings = readConfig({ strategy: { readImageCommand: 'read_image' } }).warnings;
    check('A8  an invalid name warns once, naming the key and the verdict',
      warnings.length === 1 && warnings[0].includes('strategy.readImageCommand')
        && warnings[0].includes('read_image') && warnings[0].includes('disabled'),
      JSON.stringify(warnings));
    check('A9  the invalid-name warning is not an unknown-key warning',
      !warnings.some((w) => w.includes('unknown key')), JSON.stringify(warnings));
  }
  eq('A10 a volatile ref wrapping the value is unwrapped',
    readConfig({ strategy: { get: () => ({ readImageCommand: 'see-image' }) } }).strategy.readImageCommand, 'see-image');

  // The pure normalizer, exercised directly.
  eq('A11 absent / null / non-string values take the default',
    [normalizeReadImageCommand(undefined), normalizeReadImageCommand(null),
      normalizeReadImageCommand(42), normalizeReadImageCommand({}), normalizeReadImageCommand(['readimage'])],
    ['readimage', 'readimage', 'readimage', 'readimage', 'readimage']);
  eq('A12 an explicit "" (or whitespace-only) disables without a warning',
    [normalizeReadImageCommand('', []), normalizeReadImageCommand('   ', [])], ['', '']);
  eq('A13 a valid name is trimmed and lowercased',
    normalizeReadImageCommand('  Read-Image  '), 'read-image');
  {
    const warnings = [];
    eq('A14 names outside the kebab grammar disable and warn',
      [normalizeReadImageCommand('read_image', warnings), normalizeReadImageCommand('read image', warnings),
        normalizeReadImageCommand('-bad', warnings), normalizeReadImageCommand('bad-', warnings),
        normalizeReadImageCommand('a/b', warnings)],
      ['', '', '', '', '']);
    check('A15 one warning per invalid name, pushed into the caller\'s array',
      warnings.length === 5 && warnings.every((w) => w.includes('not a lowercase kebab-case name')),
      JSON.stringify(warnings));
  }
  check('A16 an invalid name with no warnings array never throws',
    normalizeReadImageCommand('read_image') === '');
  eq('A17 a volatile ref is unwrapped by the normalizer too',
    normalizeReadImageCommand({ get: () => 'see-image' }), 'see-image');
  eq('A18 a throwing volatile ref falls back to the default',
    normalizeReadImageCommand({ get: () => { throw new Error('boom'); } }), 'readimage');
  {
    // The command registry's own COMMAND_NAME requires a leading letter, so a
    // digit-leading name could never be invoked as a command: refuse it here,
    // at config time, instead of failing registration at boot.
    const warnings = [];
    eq('A22 a digit-leading name is refused',
      normalizeReadImageCommand('1read', warnings), '');
    check('A23 the digit-leading refusal warns and disables',
      warnings.length === 1 && warnings[0].includes('1read') && warnings[0].includes('disabled'),
      JSON.stringify(warnings));
  }

  if (plugin.Config === undefined) {
    console.log('WARN  the Config schema is unavailable (schemastery did not resolve); schema checks are skipped');
  } else {
    eq('A19 the schema-validated config carries the name through',
      readConfig(new plugin.Config({ strategy: { readImageCommand: 'see-image' } })).strategy.readImageCommand, 'see-image');
    eq('A20 a schema-validated empty config defaults to "readimage"',
      readConfig(new plugin.Config({})).strategy.readImageCommand, 'readimage');
    check('A21 the schema rejects a non-string readImageCommand',
      throws(() => new plugin.Config({ strategy: { readImageCommand: 42 } })), 'the schema accepted a number');
  }
}

// ===========================================================================
console.log('\n--- B. the pure gesture scanner (readImageGestureInMessages) ---');
// ===========================================================================
{
  eq('B1  a bare /readimage gesture is found',
    readImageGestureInMessages([userText('/readimage')], 'readimage'), true);
  eq('B2  a gesture mid-sentence is found',
    readImageGestureInMessages([userText('please /readimage what does the diagram say?')], 'readimage'), true);
  eq('B3  leading and trailing whitespace are word boundaries',
    readImageGestureInMessages([userText('\t/readimage\n')], 'readimage'), true);
  eq('B4  a gesture in a later text block of the same message is found',
    readImageGestureInMessages([{
      source: { kind: 'user' },
      content: [{ type: 'image', url: 'x' }, { type: 'text', text: 'nothing here' }, { type: 'text', text: 'yes /readimage' }],
    }], 'readimage'), true);
  eq('B5  a custom command name matches its own gesture',
    readImageGestureInMessages([userText('/see-image look')], 'see-image'), true);

  // The disabling '' and non-string commands never match.
  eq('B6  an empty command matches nothing',
    readImageGestureInMessages([userText('/readimage')], ''), false);
  eq('B7  a non-string command matches nothing',
    [readImageGestureInMessages([userText('/readimage')], undefined),
      readImageGestureInMessages([userText('/readimage')], 42)], [false, false]);

  // Gesture boundary rules — the harness's own grammar, not a looser one.
  eq('B8  /usr/bin is not a gesture (a slash cannot follow the name)',
    readImageGestureInMessages([userText('run /usr/bin/env now')], 'readimage'), false);
  eq('B9  a/readimage is not a gesture (the slash needs a word boundary before it)',
    readImageGestureInMessages([userText('see a/readimage here')], 'readimage'), false);
  eq('B10 punctuation glued to the name is not a boundary',
    readImageGestureInMessages([userText('see /readimage, then stop')], 'readimage'), false);
  eq('B11 a fraction is not a gesture',
    readImageGestureInMessages([userText('about 1/2 of the chart')], 'readimage'), false);
  eq('B12 a different name does not match',
    [readImageGestureInMessages([userText('/readimages look')], 'readimage'),
      readImageGestureInMessages([userText('/read-image look')], 'readimage'),
      readImageGestureInMessages([userText('/readimage look')], 'see-image')],
    [false, false, false]);
  eq('B13 an uppercase gesture is outside the grammar',
    readImageGestureInMessages([userText('/ReadImage look')], 'readimage'), false);

  // Only direct user text counts: no other source can forge the gesture.
  eq('B14 skill-invocation, model, tool and runtime-context sources are ignored',
    [
      readImageGestureInMessages([{ source: { kind: 'skill-invocation', name: 'readimage' } }], 'readimage'),
      readImageGestureInMessages([{ source: { kind: 'model' }, content: [{ type: 'text', text: '/readimage' }] }], 'readimage'),
      readImageGestureInMessages([{ source: { kind: 'tool' }, content: [{ type: 'text', text: '/readimage' }] }], 'readimage'),
      readImageGestureInMessages([{ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '/readimage' }] }], 'readimage'),
    ], [false, false, false, false]);
  eq('B15 a non-text block carrying gesture-looking text is ignored',
    readImageGestureInMessages([{
      source: { kind: 'user' },
      content: [{ type: 'image', text: '/readimage' }, { type: 'text', text: 42 }],
    }], 'readimage'), false);

  // Hostile shapes: never throw, never match.
  eq('B16 null, non-array and garbage batches never throw and never match',
    [readImageGestureInMessages(null, 'readimage'), readImageGestureInMessages(undefined, 'readimage'),
      readImageGestureInMessages('not-an-array', 'readimage'),
      readImageGestureInMessages([null, 7, 'x', { source: null }, { source: 42 }], 'readimage'),
      readImageGestureInMessages([{ source: { kind: 'user' }, content: [null, 'x', { type: 'text' }, { type: 'text', text: null }] }], 'readimage')],
    [false, false, false, false, false]);
  eq('B17 a valid gesture inside a hostile batch is still found',
    readImageGestureInMessages([null, { source: { kind: 'user' }, content: [42, { type: 'text', text: ' /readimage ' }] }], 'readimage'), true);
}

// The scanner must recognise exactly the gestures the harness itself turns into
// a skill invocation, so pin the grammar against dsh-tool-skill's own literals.
{
  const DSH_TOOL_SKILL = dshFile('dsh-tool-skill', 'lib/index.js');
  if (DSH_TOOL_SKILL === undefined) {
    console.log('WARN  no DSH installation found (set DSH_INSTALL_DIR); the gesture-grammar pin is skipped');
  } else {
    const literal = (source, name) => (source.match(new RegExp(`const ${name} = (.+);`)) ?? [])[1];
    const mine = readFileSync(PLUGIN, 'utf8');
    const theirs = readFileSync(DSH_TOOL_SKILL, 'utf8');
    check('B18 the gesture grammar is byte-identical to dsh-tool-skill\'s',
      literal(mine, 'SKILL_GESTURE') !== undefined && literal(mine, 'SKILL_GESTURE') === literal(theirs, 'SKILL_GESTURE'),
      `${literal(mine, 'SKILL_GESTURE') ?? '(not found)'} vs ${literal(theirs, 'SKILL_GESTURE') ?? '(not found)'}`);
    // dsh-tool-skill ships no standalone SKILL_NAME constant: the kebab name
    // grammar IS the gesture's capture group. Pin the plugin's name grammar
    // against that group, so the two can never drift apart.
    const nameBody = (literal(mine, 'SKILL_NAME') ?? '').match(/^\/\^(.*)\$\/$/)?.[1];
    const gesture = literal(theirs, 'SKILL_GESTURE');
    check('B19 the name grammar is byte-identical to the gesture\'s name capture group',
      nameBody !== undefined && gesture !== undefined && gesture.includes(nameBody),
      `${nameBody ?? '(not found)'} vs ${gesture ?? '(not found)'}`);
  }
}

// ===========================================================================
console.log('\n--- C. command registration and the forwarding handler ---');
// ===========================================================================
{
  const h = harness(config());
  const def = h.command('readimage');
  check('C1  apply registers a command named "readimage"', def !== undefined,
    h.commands.map((entry) => entry.definition.name).join(',') || '(none)');
  check('C2  the command declares attachment support', def?.input?.attachments === true, JSON.stringify(def?.input));
  check('C3  the command declares a non-empty input hint',
    typeof def?.input?.hint === 'string' && def.input.hint.trim() !== '', JSON.stringify(def?.input));
  check('C4  the command exposes a handler function', typeof def?.handler === 'function');
  check('C5  the command carries a non-empty description',
    typeof def?.description === 'string' && def.description.trim() !== '');
  check('C6  exactly one live command is named "readimage" (the /quicktask sibling registers too, 0.7.1)',
    h.commands.filter((entry) => entry.definition.name === 'readimage' && !entry.disposed).length === 1,
    `${h.commands.length} registrations: ${h.commands.map((entry) => entry.definition.name).join(',')}`);
}

{
  // The happy path: ONE frozen user message, token included, attachments intact.
  const h = harness(config());
  const a = h.add(modelAgent('c7'));
  const result = h.command('readimage').handler({ agent: a, rawInput: ' what does the diagram say?', attachments: [IMG], signal: undefined });
  eq('C7  a question with an attachment returns success', result, { kind: 'success' });
  check('C8  exactly one message was forwarded', a.forwarded.length === 1, `${a.forwarded.length} messages`);
  const msg = a.forwarded[0];
  eq('C9  the forwarded message is a user message', msg?.role, 'user');
  eq('C10 the forwarded source is a direct user source', msg?.source, { kind: 'user' });
  check('C11 the forwarded id is a fresh UUID',
    typeof msg?.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(msg.id),
    String(msg?.id));
  eq('C12 the text block rebuilds the original line, token included',
    msg?.content?.[0], { type: 'text', text: '/readimage what does the diagram say?' });
  check('C13 the attachment block is forwarded unchanged (by identity)', msg?.content?.[1] === IMG);
  check('C14 the message, source, content and text block are frozen',
    Object.isFrozen(msg) && Object.isFrozen(msg.source) && Object.isFrozen(msg.content) && Object.isFrozen(msg.content[0]));
  // A second invocation must mint a different identity.
  h.command('readimage').handler({ agent: a, rawInput: ' again', attachments: [] });
  check('C15 a second forwarded message gets a different UUID', a.forwarded[1]?.id !== msg?.id);
  eq('C16 the second line keeps its own raw input verbatim',
    a.forwarded[1]?.content?.[0]?.text, '/readimage again');
}

{
  // Bare command: usage error without attachments, success with them.
  const h = harness(config());
  const a = h.add(modelAgent('c17'));
  const bare = h.command('readimage').handler({ agent: a, rawInput: '   ', attachments: [] });
  check('C17 a whitespace-only bare command with no attachments is a usage error',
    bare?.kind === 'error' && typeof bare.text === 'string' && bare.text.includes('usage:'), JSON.stringify(bare));
  eq('C17b the usage error keeps the exact 0.7.0 wording',
    bare?.text,
    'usage: /readimage <question> — attach the image(s) to read; the message runs on the vision model for one turn');
  check('C18 the usage error forwards nothing', a.forwarded.length === 0);
  const withImage = h.command('readimage').handler({ agent: a, rawInput: '', attachments: [IMG] });
  eq('C19 a bare command WITH an attachment succeeds', withImage, { kind: 'success' });
  eq('C20 the bare-with-attachment line is just the token', a.forwarded[0]?.content?.[0]?.text, '/readimage');
  check('C21 the attachment rides along', a.forwarded[0]?.content?.[1] === IMG);
  // A non-string rawInput is treated as empty, not coerced into the line.
  const nonString = h.command('readimage').handler({ agent: a, rawInput: 42, attachments: [IMG] });
  eq('C22 a non-string rawInput with an attachment still succeeds', nonString, { kind: 'success' });
  eq('C23 the non-string rawInput contributes nothing to the line', a.forwarded[1]?.content?.[0]?.text, '/readimage');
}

{
  // Every refusal path: an error result, never a throw, nothing forwarded.
  const refuse = (label, raw, invocation, fragment) => {
    const h = harness(raw);
    const a = h.add(modelAgent('refusal'));
    let result;
    let thrown;
    try { result = h.command('readimage').handler(invocation(a)); } catch (error) { thrown = error; }
    check(label, thrown === undefined && result?.kind === 'error'
      && typeof result.text === 'string' && result.text.includes(fragment) && a.forwarded.length === 0,
      thrown?.message ?? JSON.stringify(result));
  };
  refuse('C24 a disabled manager refuses the command', { ...config(), enabled: false },
    (a) => ({ agent: a, rawInput: 'look', attachments: [IMG] }), 'disabled');
  refuse('C25 advisory mode refuses the command', config({ mode: 'advisory' }),
    (a) => ({ agent: a, rawInput: 'look', attachments: [IMG] }), 'advisory');
  refuse('C26 zero vision models (vision AND execution empty) refuse the command',
    config({}, { vision: { models: [] }, execution: { models: [] } }),
    (a) => ({ agent: a, rawInput: 'look', attachments: [IMG] }), 'no vision model');
  refuse('C27 an agent without followup refuses the command', config(),
    (a) => ({ agent: { ...a, followup: undefined }, rawInput: 'look', attachments: [IMG] }), 'no agent inbox');
  refuse('C28 a missing agent refuses the command', config(),
    () => ({ rawInput: 'look', attachments: [IMG] }), 'no agent inbox');
  refuse('C29 an aborted signal refuses the command', config(),
    (a) => ({ agent: a, rawInput: 'look', attachments: [IMG], signal: { aborted: true } }), 'cancelled');
  refuse('C30 a throwing followup becomes an error result, never a throw', config(),
    (a) => ({ agent: { ...a, followup: () => { throw new Error('inbox closed'); } }, rawInput: 'look', attachments: [IMG] }), 'inbox closed');
}

{
  // The vision role falls back to execution: a configured execution tier alone
  // is enough for the command to run.
  const h = harness(config({}, { vision: { models: [] } }));
  const a = h.add(modelAgent('c31'));
  const result = h.command('readimage').handler({ agent: a, rawInput: 'look', attachments: [IMG] });
  eq('C31 an empty vision tier with a configured execution tier still succeeds', result, { kind: 'success' });
}

// ===========================================================================
console.log('\n--- D. volatile reload re-arms the command ---');
// ===========================================================================
{
  // A Settings save renames the command: the old registration is disposed and
  // the new name is armed, with no restart and no re-apply.
  const raw = config();
  const h = harness(raw);
  check('D1  the boot registration is "readimage"', h.command('readimage') !== undefined);
  raw.strategy.readImageCommand = 'see-image';
  h.emit('loader/volatile-update');
  check('D2  the rename disposes the old registration', h.commands[0]?.disposed === true);
  check('D3  the rename registers the new name', h.command('see-image') !== undefined,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  check('D4  the old name is no longer live', h.command('readimage') === undefined);
  // The gesture scan follows the live config name too.
  const renamed = h.add(modelAgent('d5'));
  h.claim(renamed, userText('/see-image look at this'), 1);
  routeEq('D5  the renamed gesture routes vision', renamed.current, VISION);
  const stale = h.add(modelAgent('d6'));
  h.claim(stale, userText('/readimage look at this'), 1);
  routeEq('D6  the old gesture no longer binds after the rename', stale.current, MAIN);
}

{
  // The disabling "" disposes the registration and registers nothing.
  const raw = config();
  const h = harness(raw);
  raw.strategy.readImageCommand = '';
  h.emit('loader/volatile-update');
  check('D7  the disabling save disposes the registration', h.commands[0]?.disposed === true);
  check('D8  no live registration remains under the disabled name',
    h.command('readimage') === undefined,
    h.commands.map((entry) => `${entry.definition.name}${entry.disposed ? '(disposed)' : ''}`).join(','));
  const a = h.add(modelAgent('d9'));
  h.claim(a, userText('/readimage look'), 1);
  routeEq('D9  the gesture is inert once the command is disabled', a.current, MAIN);
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Read-image command:'));
  check('D10 routes reports the disabled state after the save',
    line !== undefined && line.includes('(disabled)'), line ?? '(none)');
}

{
  // An invalid name on a save warns and disables, exactly like at boot.
  const raw = config();
  const h = harness(raw);
  raw.strategy.readImageCommand = 'Bad_Name';
  h.emit('loader/volatile-update');
  check('D11 the invalid save disposes the registration', h.commands[0]?.disposed === true);
  check('D12 the invalid save logs the kebab-grammar warning',
    h.logs.some(([level, message]) => level === 'warn' && message.includes('not a lowercase kebab-case name')),
    h.logs.map(([, m]) => m).join(' | '));
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Read-image command:'));
  check('D13 routes reports the disabled state for the invalid name',
    line !== undefined && line.includes('(disabled)'), line ?? '(none)');
}

// ===========================================================================
console.log('\n--- E. the turn-keyed override (DSH 0.2.x selection transport) ---');
// ===========================================================================
{
  // The ordering contract: the claim listener exists beside the prepended
  // pre-step observer and the request observer.
  const h0 = harness(config());
  check('E1  the claim listener is registered as agent/inbox/claimed',
    h0.registrations.some((r) => r.event === 'agent/inbox/claimed'), 'no claim listener');
  const preReg = h0.registrations.find((r) => r.event === 'agent/pre-step');
  check('E2  the pre-step listener is registered prepended',
    preReg !== undefined && preReg.opts?.prepend === true, JSON.stringify(preReg?.opts));
}

{
  // The full lifecycle: claim -> model.current read -> pre-step -> request,
  // through a tool-loop step and into the next plain turn.
  const h = harness(config());
  const a = h.add(modelAgent('e3'));
  h.claim(a, userText('/readimage what is in this picture?'), 1);
  eq('E3  the claimed gesture selects the vision route', a.selections.at(-1), VISION);
  routeEq('E4  model.current() reads vision after the claim', a.model.current(), VISION);
  await h.preStep(a, [userText('/readimage what is in this picture?')], { turn: 1, step: 1 });
  check('E5  the first pre-step does not reselect the same route', a.selections.length === 1, `${a.selections.length} selections`);
  const fixed = { ...VISION };
  const out = await h.request(a, fixed, 1, 1);
  check('E6  the request returns the step-fixed route by identity', out === fixed);
  routeEq('E7  the commanded request rides vision', out, VISION);
  // A tool-loop step of the SAME turn: no new claim, still vision.
  await h.preStep(a, [], { turn: 1, step: 2 });
  routeEq('E8  a later step of the commanded turn keeps vision', a.model.current(), VISION);
  check('E9  the later step does not reselect', a.selections.length === 1);
  await h.request(a, { ...VISION }, 1, 2);
  // Usage and trigger are recorded for the commanded turn.
  const usage = await h.tool().execute({ action: 'usage' });
  check('E10 usage records the vision role for the commanded turn',
    usage.includes('vision  pku-corpus/vision-tier') && usage.includes('2 req'), usage);
  check('E11 the selection log names the vision role and the command trigger',
    h.logs.some(([level, message]) => level === 'info' && message.includes('(vision)') && message.includes('command:readimage')),
    h.logs.map(([, m]) => m).join(' | '));
  const report = await h.tool().execute({ action: 'report' });
  check('E12 report prints the Read-image command trigger block',
    report.includes('Read-image command:') && report.includes('→ /readimage'), report.slice(0, 200));
  // The NEXT turn claiming a plain message returns to main.
  h.claim(a, userText('thanks, now fix the bug'), 2);
  eq('E13 the next plain turn selects main again', a.selections.at(-1), MAIN);
  await h.preStep(a, [], { turn: 2, step: 1 });
  routeEq('E14 the plain turn stays on main', a.model.current(), MAIN);
  const plain = await h.request(a, { ...MAIN }, 2, 1);
  routeEq('E15 the plain request rides main', plain, MAIN);
  const reportAfter = await h.tool().execute({ action: 'report' });
  check('E16 the command trigger block is gone once a plain turn served',
    !reportAfter.includes('Read-image command:'), reportAfter.split('\n').find((l) => l.includes('Read-image')) ?? '(none)');
}

{
  // The pre-step seam binds the gesture itself when the claim seam missed it.
  const h = harness(config());
  const a = h.add(modelAgent('e17'));
  await h.preStep(a, [userText('/readimage look at this')], { turn: 1, step: 1 });
  routeEq('E17 a pre-step batch binds the override without a claim', a.model.current(), VISION);
  const out = await h.request(a, { ...VISION }, 1, 1);
  routeEq('E18 the commanded request rides vision', out, VISION);
  // A pre-step whose turn differs ends the override.
  await h.preStep(a, [], { turn: 2, step: 1 });
  routeEq('E19 a different turn at pre-step ends the override', a.model.current(), MAIN);
  const plain = await h.request(a, { ...MAIN }, 2, 1);
  routeEq('E20 the next turn rides main', plain, MAIN);
}

{
  // Mid-turn steering (same turn number, no gesture) must NOT cancel vision.
  const h = harness(config());
  const a = h.add(modelAgent('e21'));
  h.claim(a, userText('/readimage read the chart'), 1);
  h.claim(a, userText('actually also check the legend'), 1);
  routeEq('E21 a mid-turn steering message keeps vision', a.model.current(), VISION);
  check('E22 the steering message does not reselect', a.selections.length === 1);
  await h.preStep(a, [userText('actually also check the legend')], { turn: 1, step: 2 });
  routeEq('E23 a mid-turn pre-step keeps vision', a.model.current(), VISION);
}

{
  // Two consecutive gesture turns stay on vision; the third plain turn ends it.
  const h = harness(config());
  const a = h.add(modelAgent('e24'));
  h.claim(a, userText('/readimage first image'), 1);
  h.claim(a, userText('/readimage second image'), 2);
  routeEq('E24 a consecutive gesture turn stays on vision', a.model.current(), VISION);
  check('E25 the consecutive gesture does not reselect the same route', a.selections.length === 1);
  h.claim(a, userText('now summarize'), 3);
  eq('E26 the plain turn after two gesture turns selects main', a.selections.at(-1), MAIN);
}

{
  // A non-integer turn never binds: the override is keyed to a real turn number.
  const h = harness(config());
  const a = h.add(modelAgent('e27'));
  // Drive the seam directly: the claim helper defaults an absent turn to 1, so
  // a truly turn-less payload must be shaped by hand.
  h.handlers.get('agent/inbox/claimed')({ agent: a, message: userText('/readimage look'), turn: undefined });
  routeEq('E27 a claim with no turn number does not bind the override', a.model.current(), MAIN);
  await h.preStep(a, [userText('/readimage look')], { turn: '1', step: 1 });
  routeEq('E28 a pre-step with a non-integer turn does not bind either', a.model.current(), MAIN);
}

// ===========================================================================
console.log('\n--- F. a hand-picked composer model is restored afterwards ---');
// ===========================================================================
{
  // The gesture turn forces vision past the hybrid gate; the next plain turn
  // hands the remembered pick BACK to the UI, then main routes the turn — a
  // composer pick is no longer a routing lock.
  const h = harness(config());
  const a = h.add(modelAgent('f1', { current: { ...COMPOSER } }));
  h.claim(a, userText('/readimage read this screenshot'), 1);
  eq('F1  the gesture turn forces vision even over a foreign pick', a.selections.at(-1), VISION);
  routeEq('F2  the commanded turn rides vision', a.model.current(), VISION);
  await h.request(a, { ...VISION }, 1, 1);
  // The next plain turn: hand the pick back, then route main over it.
  h.claim(a, userText('back to work'), 2);
  eq('F3  the next plain turn routes main after handing the pick back', a.selections.at(-1), MAIN);
  routeEq('F4  main is the current route again', a.model.current(), MAIN);
  check('F5  the pick was restored, then main replaced it (three selections)',
    a.selections.length === 3 && a.selections[1].provider === COMPOSER.provider && a.selections[1].model === COMPOSER.model,
    JSON.stringify(a.selections));
  check('F6  the restore is logged',
    h.logs.some(([level, message]) => level === 'info' && message.includes('restored the hand-picked user-picked/composer-choice')),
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
  // never the vision route the manager itself selected.
  const h = harness(config());
  const a = h.add(modelAgent('f13', { current: { ...COMPOSER } }));
  h.claim(a, userText('/readimage first'), 1);
  h.claim(a, userText('/readimage second'), 2);
  check('F13 the consecutive gesture turn does not reselect', a.selections.length === 1);
  h.claim(a, userText('done with images'), 3);
  eq('F14 the original pick (not vision) is restored after two gesture turns', a.selections[1], COMPOSER);
  check('F15 three selections were recorded: vision, the restored pick, then main',
    a.selections.length === 3 && a.selections[0].model === VISION.model
      && a.selections[1].model === COMPOSER.model && a.selections[2].model === MAIN.model,
    JSON.stringify(a.selections));
}

{
  // With no foreign pick there is nothing to restore: the next turn rides main.
  const h = harness(config());
  const a = h.add(modelAgent('f16'));
  h.claim(a, userText('/readimage look'), 1);
  h.claim(a, userText('plain again'), 2);
  eq('F16 a default-driven session restores nothing and selects main', a.selections.at(-1), MAIN);
  check('F17 no composer route appears in the selections',
    !a.selections.some((s) => s.provider === COMPOSER.provider), JSON.stringify(a.selections));
}

{
  // A composer pick made AFTER the commanded turn is newer than the one
  // remembered at command time: the restore must skip the stale memory, not
  // clobber the newer pick. Main then routes the plain turn regardless (a pick
  // is no longer a lock). A pick is set directly on `current` because a
  // composer pick is not a manager selection and must not hit `selections`.
  const h = harness(config());
  const a = h.add(modelAgent('f18', { current: { ...COMPOSER } }));
  h.claim(a, userText('/readimage read this screenshot'), 1);
  routeEq('F18 the commanded turn rides vision over the remembered pick', a.model.current(), VISION);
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

{
  // A newer pick made BETWEEN two commanded turns is what the second turn
  // remembers and what is restored after it — never the stale first pick.
  // Main then routes the plain turn (the restored pick is not a lock).
  const h = harness(config());
  const a = h.add(modelAgent('f22', { current: { ...COMPOSER } }));
  h.claim(a, userText('/readimage first'), 1);
  a.current = { provider: 'user-picked', model: 'newer-choice' };
  h.claim(a, userText('/readimage second'), 2);
  eq('F22 the second commanded turn reselects vision over the newer pick', a.selections.at(-1), VISION);
  h.claim(a, userText('plain again'), 3);
  eq('F23 the restore after the second turn hands back the NEWER pick', a.selections[2],
    { provider: 'user-picked', model: 'newer-choice' });
  check('F24 the stale first pick never appears in any selection',
    !a.selections.some((s) => s.model === COMPOSER.model), JSON.stringify(a.selections));
}

// ===========================================================================
console.log('\n--- G. precedence: plan mode and planning skills ---');
// ===========================================================================
{
  // Plan mode active + gesture: vision for the commanded turn, planning after.
  const h = harness(config());
  const a = h.add(modelAgent('g1', { __plan: true }));
  h.claim(a, userText('/readimage read this diagram'), 1);
  eq('G1  the gesture outranks plan mode for its own turn', a.selections.at(-1), VISION);
  h.claim(a, userText('now design the fix'), 2);
  eq('G2  the next plain turn returns to planning under plan mode', a.selections.at(-1), PLAN);
}

{
  // A planning skill in the same pre-step batch + gesture: vision for the
  // commanded turn, planning again afterwards (the skill is sticky).
  const h = harness(config());
  const a = h.add(modelAgent('g3'));
  await h.preStep(a, [userText('/grilling /readimage read this chart')], { turn: 1, step: 1 });
  routeEq('G3  the gesture outranks the planning skill for its own turn', a.model.current(), VISION);
  const commanded = await h.request(a, { ...VISION }, 1, 1);
  routeEq('G4  the commanded request rides vision', commanded, VISION);
  await h.preStep(a, [userText('next question please')], { turn: 2, step: 1 });
  routeEq('G5  the next turn returns to planning (the skill is sticky)', a.model.current(), PLAN);
  // The report reads the last REQUEST's recorded trigger, so the planning turn
  // must actually run before its skill trigger replaces the command trigger.
  await h.request(a, { ...PLAN }, 2, 1);
  const report = await h.tool().execute({ action: 'report' });
  check('G6  the report names the planning-skill trigger after the commanded turn',
    report.includes('Planning skill trigger:') && report.includes('→ grilling'), report.slice(0, 240));
  check('G7  the command trigger block is gone once the skill turn served',
    !report.includes('Read-image command:'), report.split('\n').find((l) => l.includes('Read-image')) ?? '(none)');
}

// ===========================================================================
console.log('\n--- H. subagent sessions are unaffected ---');
// ===========================================================================
{
  const h = harness(config());
  const parent = h.add(modelAgent('h1-parent'));
  const child = h.add(modelAgent('h1-child', { session: { header: { origin: 'subagent' }, events: [] } }));
  h.childRows.push({ id: child.id, parentId: parent.id, label: '', mode: 'one-shot', createdAt: 1 });
  // The claim/pre-step seams read the child's label from the catalog, which the
  // harness's eager subagent/start lookup normally warms before the first claim.
  // Warm it here through the awaited request path (factsFor) so the seams have
  // the label available — without this the child legitimately rides its
  // inherited route until the catalog resolves (the documented cold-start race).
  await h.request(child, { ...DEFAULT_ROUTE }, 1, 1);
  // A claimed gesture in a child must NOT bind the override: label drives it.
  h.claim(child, userText('/readimage look at this'), 2);
  routeEq('H1  a child gesture does not bind vision (empty label -> execution)', child.model.current(), EXEC);
  await h.preStep(child, [userText('/readimage look at this')], { turn: 2, step: 1 });
  routeEq('H2  a child pre-step gesture stays label-driven', child.model.current(), EXEC);
  const out = await h.request(child, { ...EXEC }, 2, 1);
  routeEq('H3  the child request rides execution, not vision', out, EXEC);
  check('H4  the child recorded no vision selection',
    !child.selections.some((s) => s.model === VISION.model), JSON.stringify(child.selections));
  // The parent is unaffected by the child's gesture.
  h.claim(parent, userText('plain parent question'), 1);
  routeEq('H5  the parent still routes main', parent.model.current(), MAIN);
  // Label-driven classification still routes a vision-labelled child.
  const visionChild = h.add(modelAgent('h6-child', { session: { header: { origin: 'subagent' }, events: [] } }));
  h.childRows.push({ id: visionChild.id, parentId: parent.id, label: 'vision: inspect the mockup', mode: 'one-shot', createdAt: 2 });
  await h.request(visionChild, { ...DEFAULT_ROUTE }, 1, 1);
  h.claim(visionChild, userText('inspect this'), 2);
  routeEq('H6  a vision-labelled child still routes vision by label', visionChild.model.current(), VISION);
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
  h.claim(a, userText('/readimage look'), 1);
  const beforeBind = await h.request(a, { ...COMPOSER }, 1, 1);
  routeEq('I1  the claim seam alone does not bind on a 0.1.x agent (main routes, not vision)', beforeBind, MAIN);
  await h.preStep(a, [userText('/readimage read this')], { turn: 1, step: 1 });
  check('I2  pre-step records no selection on a harness without a selection surface',
    a.selections === undefined);
  const commanded = await h.request(a, { ...COMPOSER }, 1, 1);
  routeEq('I3  the commanded turn rewrites the explicit pick to vision', commanded, VISION);
  const report = await h.tool().execute({ action: 'report' });
  check('I4  the rewrite is recorded as the one-turn read-image application',
    report.includes('applied (read-image command, one turn)'), report.slice(0, 240));
  const after = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I5  the next turn routes main again (the pick no longer vetoes)', after, MAIN);
  await h.preStep(a, [], { turn: 2, step: 1 });
  const afterEnd = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I6  ending the override at pre-step still routes main', afterEnd, MAIN);
  const reportAfter = await h.tool().execute({ action: 'report' });
  check('I7  the plain turn after the command is recorded as a normal application',
    reportAfter.includes('applied') && !reportAfter.includes('explicit session selection (respected)'),
    reportAfter.slice(0, 240));
}

{
  // The durable fold variant: a logged model/selection event proves the pick,
  // with no stateOf override — exactly what a resumed session brings.
  const h = harness(config());
  const a = h.add(requestAgent('i8', {
    session: { header: {}, events: [ev('model/selection', { provider: COMPOSER.provider, model: COMPOSER.model })] },
  }));
  await h.preStep(a, [userText('/readimage read this')], { turn: 1, step: 1 });
  const commanded = await h.request(a, { ...COMPOSER }, 1, 1);
  routeEq('I8  a durable explicit selection is bypassed for the commanded turn', commanded, VISION);
  const after = await h.request(a, { ...COMPOSER }, 2, 1);
  routeEq('I9  the durable pick no longer vetoes main on the next turn', after, MAIN);
}

{
  // Without an explicit selection the legacy path rewrites normally: vision
  // for the commanded turn, main for the next.
  const h = harness(config());
  const a = h.add(requestAgent('i10'));
  await h.preStep(a, [userText('/readimage look')], { turn: 1, step: 1 });
  const commanded = await h.request(a, { ...DEFAULT_ROUTE }, 1, 1);
  routeEq('I10 the commanded turn rewrites the default to vision', commanded, VISION);
  const after = await h.request(a, { ...DEFAULT_ROUTE }, 2, 1);
  routeEq('I11 the next turn rewrites the default to main', after, MAIN);
}

// ===========================================================================
console.log('\n--- J. the model_manager surfaces and the cheat sheet ---');
// ===========================================================================
{
  const h = harness(config());
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Read-image command:'));
  check('J1  routes prints a Read-image command line', line !== undefined, routes.slice(0, 120));
  check('J2  routes names /readimage and its attachment support when registered',
    line !== undefined && line.includes('/readimage') && line.includes('Registered with attachment support'),
    line ?? '(none)');
}

{
  const h = harness(config({ readImageCommand: '' }));
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Read-image command:'));
  check('J3  routes reports the disabled state for ""',
    line !== undefined && line.includes('(disabled)'), line ?? '(none)');
}

{
  // No commands service in the composition: the gesture still routes, but the
  // command is NOT registered, and routes says so.
  const h = harness(config(), { commands: false });
  check('J4  no command is registered without the commands service', h.commands.length === 0);
  const routes = await h.tool().execute({ action: 'routes' });
  const line = routes.split('\n').find((l) => l.startsWith('Read-image command:'));
  check('J5  routes reports the NOT-registered variant',
    line !== undefined && line.includes('NOT registered (no commands service'), line ?? '(none)');
  const a = h.add(modelAgent('j6'));
  h.claim(a, userText('/readimage look'), 1);
  routeEq('J6  the plain-text gesture still routes vision without the command', a.model.current(), VISION);
}

{
  // The cheat sheet advertises the command when the vision tier has models.
  const h = harness(config());
  const sheet = h.cheatSheet();
  check('J7  the cheat sheet mentions /readimage when vision has models',
    sheet.includes('/readimage') && sheet.includes('vision'), sheet.slice(0, 200));
}

{
  const h = harness(config({ readImageCommand: '' }));
  check('J8  the cheat sheet omits /readimage when the command is disabled',
    !h.cheatSheet().includes('/readimage'), h.cheatSheet().slice(0, 200));
}

{
  const h = harness(config({}, { vision: { models: [] }, execution: { models: [] } }));
  check('J9  the cheat sheet omits /readimage when the vision tier has no models',
    !h.cheatSheet().includes('/readimage'), h.cheatSheet().slice(0, 200));
}

{
  // The handler refuses the command while disabled or advisory, so the sheet
  // must not advertise it either — no empty promises.
  const disabled = harness({ ...config(), enabled: false });
  check('J11 the cheat sheet omits /readimage while the manager is disabled',
    !disabled.cheatSheet().includes('/readimage'), disabled.cheatSheet().slice(0, 200));
  const advisory = harness(config({ mode: 'advisory' }));
  check('J12 the cheat sheet omits /readimage while the manager is advisory',
    !advisory.cheatSheet().includes('/readimage'), advisory.cheatSheet().slice(0, 200));
}

{
  // A plain turn leaves no command trigger block in the report.
  const h = harness(config());
  const a = h.add(modelAgent('j10'));
  h.claim(a, userText('just a plain question'), 1);
  await h.request(a, { ...MAIN }, 1, 1);
  const report = await h.tool().execute({ action: 'report' });
  check('J10 report has no command trigger block without a commanded turn',
    !report.includes('Read-image command:'), report.split('\n').find((l) => l.includes('Read-image')) ?? '(none)');
}

// ===========================================================================
console.log('\n--- K. agent/disposed drops the override cleanly ---');
// ===========================================================================
{
  // After dispose, a fresh gesture on a new agent with the SAME id rebinds
  // cleanly: no stale restore leaks from the disposed session.
  const h = harness(config());
  const first = h.add(modelAgent('k1', { current: { ...COMPOSER } }));
  h.claim(first, userText('/readimage read this'), 1);
  eq('K1  the first agent binds vision with the pick remembered', first.selections.at(-1), VISION);
  h.emit('agent/disposed', { agent: first });
  // A fresh agent reusing the id, riding the deployment default (no pick).
  h.roster.splice(h.roster.indexOf(first), 1);
  const second = h.add(modelAgent('k1'));
  h.claim(second, userText('/readimage read this again'), 1);
  eq('K2  a fresh gesture on the reused id rebinds vision', second.selections.at(-1), VISION);
  h.claim(second, userText('plain turn now'), 2);
  eq('K3  the next turn selects main, not the disposed session\'s pick', second.selections.at(-1), MAIN);
  check('K4  no stale composer restore leaked into the new agent',
    !second.selections.some((s) => s.provider === COMPOSER.provider), JSON.stringify(second.selections));
  check('K5  exactly two selections were recorded on the new agent', second.selections.length === 2);
}

console.log(`\nTALLY: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
