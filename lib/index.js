/**
 * @darkbear9494/dsh-model-manager — role-based model manager for DeepSeek Harness.
 *
 * Assign models to four roles (main / planning / execution / vision), route
 * subagent work to the right role, and report which model every subagent used.
 *
 * Design rules for this plugin (learned the hard way on DSH 0.1.7-rc.2):
 *   - No `settings.installSection` / `installSettingsSection` / `settingsNamespace`.
 *     That API was removed in 0.1.7; calling it fails *apply* and takes the whole
 *     plugin tree (and therefore startup) down. This host half instead exports a
 *     volatile `Config`, which the harness auto-generates a Settings form from
 *     (`autoGenerate` defaults to true) and which the Web client half in
 *     `client.js` renders as a model picker per role. Neither touches the removed
 *     settings API.
 *   - A volatile-only Settings save is committed in place and the loader returns
 *     before re-running `apply`, so `attach()` listens on
 *     `loader/volatile-update` to re-read this config.
 *   - No import of `@deepseek-ai/dsh-tools` / `dsh-llm` / `cordis`: those are not
 *     resolvable from a profile-installed plugin. Tools are registered in the
 *     normalized shape the registry expects, using plain JSON Schema.
 *   - Nothing optional may throw. Every integration is probed and wrapped, and
 *     `apply` has a final backstop: a misconfiguration must degrade routing,
 *     never prevent the harness from booting.
 *
 * @module @darkbear9494/dsh-model-manager
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * Optional schema dependency.
 *
 * Loaded dynamically so that a resolution failure degrades — no schema
 * validation and no auto-generated Settings page — instead of aborting module
 * load, which would fail the loader entry and therefore *startup*. cordis's
 * `resolveConfig` treats a plugin with no `Config` export as valid and passes
 * the raw config straight through (`if (!runtime.Config) return config`), and
 * `readConfig` below already normalizes raw values defensively.
 */
let z;
try {
  z = (await import('@deepseek-ai/schemastery')).default;
} catch {
  z = undefined;
}

/** Stable Cordis identity. */
export const name = 'model-manager';

const ROLE_NAMES = ['main', 'planning', 'execution', 'vision'];

const KNOWN_TOP_KEYS = ['enabled', 'pick', 'roles', 'strategy', 'update'];
const KNOWN_ROLE_KEYS = ['models', 'note'];
const KNOWN_ROUTE_KEYS = ['provider', 'model', 'reasoningEffort'];
const KNOWN_STRATEGY_KEYS = ['mode', 'visionKeywords', 'planningKeywords', 'planningSkills', 'readImageCommand', 'quickTaskCommand', 'hardTaskCommand', 'historyLimit', 'autoDelegate'];
const KNOWN_UPDATE_KEYS = ['enabled', 'registry', 'intervalHours'];

/**
 * Delegation-policy levels for `strategy.autoDelegate`.
 *
 *   off      — no policy section is rendered at all.
 *   balanced — the default: prefer subagents for multi-step and independent work.
 *   eager    — the top-level agent is instructed to orchestrate: nearly all
 *              substantive work goes to delegations.
 */
const DELEGATION_LEVELS = ['off', 'balanced', 'eager'];

/**
 * Delegation tools the policy may name. The text function checks each against
 * the assembly's scope (`tools.get(name, scope)`, the same probe
 * dsh-tool-subagent itself uses) so the policy never tells an agent to call a
 * tool it does not have.
 */
const DELEGATION_TOOL_NAMES = ['subagent', 'subagent_fork'];

/**
 * Order of the delegation-policy prompt section. Sits between the harness's
 * PLAN_POLICY (500) and TEAM_POLICY (600) placements, i.e. with the other
 * behavioural policy rows rather than with this plugin's routing cheat sheet.
 */
const DELEGATION_SECTION_ORDER = 550;

/** Registry path of this package on any npm-compatible registry. */
const UPDATE_PACKAGE_PATH = '@darkbear9494%2fdsh-model-manager';

/** Default registry consulted for the latest published version. */
const UPDATE_REGISTRY_DEFAULT = 'https://registry.npmjs.org';

/** Delay before the first update check, so boot is never blocked by it. */
const UPDATE_FIRST_CHECK_DELAY_MS = 10_000;

/** Per-request timeout for the registry fetch. */
const UPDATE_FETCH_TIMEOUT_MS = 10_000;

/** Floor for the re-check interval, so a mis-typed hour cannot hammer a registry. */
const UPDATE_MIN_INTERVAL_MS = 60_000;

/**
 * Exact HTTP path of the Model check route (0.8.0).
 *
 * One host-side check function serves two callers: the `model_manager` tool's
 * action "check" and this POST route. The Web client half cannot import from
 * the host half (browser boundary), so it hardcodes the same literal — the
 * string is therefore a contract and a host test pins it byte for byte.
 */
const CHECK_ROUTE_PATH = '/model-manager/api/check';

/**
 * Bound on a live Model-check ping.
 *
 * The ping asks for a single token and aborts on the first chunk, so the only
 * thing this timeout covers is a route that never answers at all — 15 s keeps a
 * stalled adapter from holding the request (and the agent turn) open.
 */
const CHECK_PING_TIMEOUT_MS = 15_000;

/**
 * Cap on the JSON body accepted by the check route.
 *
 * The body is two short strings and an optional boolean; anything larger can
 * only be a mistake or an attempt to make the host buffer something big.
 */
const CHECK_BODY_LIMIT_BYTES = 16 * 1024;

/**
 * The 16×16 RGBA PNG the image probe sends, base64 as it travels in source
 * (83 bytes on the wire).
 *
 * Small, because the probe exists to prove that the endpoint really takes
 * image input — not to test the model's eyesight — and a 16×16 stays at the
 * image-token floor on every tokenizer observed (4–184 tokens). It must not
 * be smaller, though: the qwen-omni family on OpenAI-compatible gateways
 * REJECTS images whose sides are 10px or below ("The image length and width
 * do not meet the model restrictions. [height:1 or width:1 must be larger
 * than 10]"), which made a 1×1 probe report a vision model as text-only.
 *
 * It must reach the attachment store as BYTES: `Buffer.from(..., 'base64')`
 * below, never the base64 string. The attachment-local store measures
 * `input.data.byteLength` and digests the bytes, so a string would be stored
 * as a text blob (or refused outright) and the digest would not match a
 * real PNG. Content-addressed storage also means repeated probes store
 * exactly one blob, however many times the check runs.
 */
const CHECK_MODEL_PROBE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR4nGNoWHDiPyWYYdSAUQNGDRguBgAAweznH3m6Sr8AAAAASUVORK5CYII=';

/**
 * Bound on remembered manager-applied routes. Held independently of
 * `strategy.historyLimit` on purpose, so lowering that diagnostic limit can
 * never cause the manager to forget a route it assigned.
 */
const MANAGER_APPLIED_LIMIT = 4096;

/**
 * Provider/model failures eligible for failover.
 *
 * Deliberately excludes:
 *   - `ABORTED` — a user or parent cancellation, never a model problem; failing
 *     over would silently change the route the next request uses.
 *   - `INVALID_REQUEST` — a 400 is a request-content problem that another model
 *     will almost certainly reject identically, so switching just burns budget.
 *   - `IMAGE_OFFLOAD_REQUIRED` — owned by `dsh-compaction-image-offload`, which
 *     offloads images and retries in place.
 *
 * `CONTENT_REFUSED` was split out of `MALFORMED_RESPONSE` in DSH 0.2.2-rc.3
 * (deepseek-refusal-code). Both stay eligible: a refusal used to arrive as
 * `MALFORMED_RESPONSE` and fail over, and the older code is inert on hosts that
 * never emit the new one, so listing both preserves the chain on every DSH in
 * the support range.
 */
const FAILOVER_CODES = new Set([
  'SERVER', 'RATE_LIMIT', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED',
  'MALFORMED_RESPONSE', 'CONTENT_REFUSED', 'PI_AI_ERROR', 'UNKNOWN', 'NO_ADAPTER',
  'INVALID_MODEL_INFO', 'INVALID_MODEL_CONTEXT', 'INVALID_MODEL_MAX_TOKENS',
  'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'INVALID_CREDENTIAL',
  'CONTEXT_WINDOW_EXCEEDED', 'UNSUPPORTED_CONTENT', 'UNSUPPORTED_REASONING_EFFORT',
]);

/** `HTTP_5xx` fallback codes are provider failures too. */
const isFailoverCode = (code) => typeof code === 'string'
  && (FAILOVER_CODES.has(code) || code.startsWith('HTTP_5'));

/**
 * Bound on model switches within one step.
 *
 * The harness's attempt loop has no global cap — it exits only on success,
 * terminal failure, or abort — so without this a route that always fails could
 * ping-pong indefinitely.
 */
const MAX_SWITCHES_PER_STEP = 3;

/**
 * Bound on automatic continuation turns after a failover.
 *
 * DSH 0.2.x fixes a step's route at step preparation, so the failed step can
 * only end and the next request runs on the selected route. The manager sends
 * that request itself as an automatic continuation; this budget is what stops
 * a permanently failing chain (and round-robin's wrap) from doing so forever.
 * It mirrors the per-step switch ceiling.
 */
const MAX_AUTO_CONTINUES = 3;

/** Package name the browser module table keys this plugin's client half by. */
const PACKAGE_NAME = '@darkbear9494/dsh-model-manager';

/**
 * Loader row id this plugin is mounted as.
 *
 * Also the settings namespace the client half binds (`configForms`/`settings`
 * are keyed by row id — the shipped Subagent settings card binds its own row id
 * `subagent-model-selection-settings` the same way).
 */
const ROW_ID = 'model-manager';

// No 'figure' here on purpose: in coding labels "figure out the bug" is far more
// common than "read figure 3", and a genuine figure-reading unit can always say
// so with a leading `vision:` prefix (which outranks every keyword). Anyone who
// wants it back can re-add it via `strategy.visionKeywords`.
const DEFAULT_VISION_KEYWORDS = [
  'vision', 'visual', 'image', 'images', 'screenshot', 'screen shot', 'ocr',
  'diagram', 'chart', 'plot', 'photo', 'picture', 'png', 'jpg',
  'jpeg', 'webp', 'gif', 'ui mock', 'render',
];

const DEFAULT_PLANNING_KEYWORDS = [
  'plan', 'planning', 'design', 'architect', 'architecture', 'analyse',
  'analyze', 'analysis', 'research', 'investigate', 'review', 'critique',
  'strategy', 'reasoning', 'reason', 'compare', 'evaluate', 'assess',
  'spec', 'specification', 'decompose', 'breakdown', 'proposal', 'root cause',
];

/**
 * Skills that put a top-level session on the planning tier.
 *
 * These are interactive thinking skills: a session that invokes one is doing
 * design/review work for its whole life, exactly like a session in plan mode,
 * so it should run on the planning role's more capable models rather than
 * `main`. `grill-me` is the user-facing alias that loads `grilling`, so both
 * names are listed. An empty list disables the trigger.
 */
const DEFAULT_PLANNING_SKILLS = ['grill-me', 'grilling'];

/**
 * The command that puts ONE turn on the vision role (0.7.0).
 *
 * Unlike a planning skill — which escalates a session for its whole life —
 * `/readimage` is per-message intent: the turn carrying it runs on the vision
 * tier (the 图像识别 role), and the next message without it routes normally
 * again. It is registered as a real harness command declaring attachment
 * support, because the ordinary prompt path refuses images outright while a
 * text-only model is selected (`MODEL_DOES_NOT_SUPPORT_IMAGES`), before any
 * routing hook runs; the command path admits the images and the handler
 * forwards them as an ordinary user message. An empty string disables it.
 */
const DEFAULT_READ_IMAGE_COMMAND = 'readimage';

/**
 * The command that latches the execution-role MODE (0.7.1; sticky since
 * 0.10.0).
 *
 * `/quicktask` switches the session to the execution tier (the 执行 role) —
 * the tier that serves delegated implementation work — and every later turn
 * of that session stays there until the mode is turned off, by the composer
 * mode chip, by `/<name> off`, or by latching the other mode. It exists for
 * the stretch of work that does not deserve the main model: a rename, a
 * one-line lookup, a "what does this error mean". While latched it outranks
 * plan mode, planning skills and a composer-picked model, and the remembered
 * composer pick is handed back once, at mode exit. Text only, on purpose:
 * unlike `/readimage` the command does not declare attachment support, so the
 * harness's executor refuses an invocation carrying attachments before
 * dispatch — an image belongs to `/readimage`, and a quick turn must never
 * land on an execution model that cannot read it. An empty string disables
 * it.
 */
const DEFAULT_QUICK_TASK_COMMAND = 'quicktask';

/**
 * The command that latches the planning-role MODE (0.9.0; sticky since
 * 0.10.0).
 *
 * `/hardtask` switches the session to the model configured for the planning
 * role — the profile's most capable tier — and every later turn of that
 * session stays there until the mode is turned off, exactly like
 * `/quicktask`. It is a MODEL choice, not plan mode: plan mode is the
 * harness's own `/plan` feature (its own tools, its whole-session life),
 * `/hardtask` never enters or leaves it — the manager only ever READS the
 * plan-mode controller. It exists for the stretch of work that needs the most
 * capable model the profile has: a root-cause investigation, an architecture
 * decision, a research-and-synthesize task, a careful design. While latched
 * it outranks plan mode, planning skills and a composer-picked model, and the
 * remembered composer pick is handed back once, at mode exit. Text only, on
 * purpose: an image belongs to `/readimage`, and a hard turn must never land
 * on a vision model by accident. An empty string disables it.
 */
const DEFAULT_HARD_TASK_COMMAND = 'hardtask';

/**
 * The manager's turn commands: per-message intent that owns its whole turn
 * (0.7.1 generalises the 0.7.0 `/readimage` machinery).
 *
 * `/readimage` stays a ONE-TURN command: the override binds to the turn whose
 * claimed input carries the gesture, then expires. `/quicktask` and
 * `/hardtask` are MODE commands (`mode: true`, since 0.10.0): the first
 * gesture LATCHES a per-session sticky mode that routes every later turn of
 * that session on the command's role until it is turned off — by the composer
 * mode chip, by `/<name> off`, or by latching the other mode. The mode
 * state is durable (a `model-manager/mode` log event per change, folded into
 * the `modelManagerMode` projection), so it survives restart and resume; a
 * new session always starts normal. The rest of the machinery —
 * composer-pick restore at mode exit, precedence over plan mode and planning
 * skills, registration and re-arm — stays shared and generic.
 *
 * Each entry names the `strategy` key holding its command name, the role its
 * turn runs on, and the surface texts (registration, refusal, routes,
 * report); `feature` is the label used in reasons and logs, `reportLabel`
 * the heading the report block prints.
 *
 * The list order is also the precedence order for the gesture scan: a
 * message carrying two command tokens binds the FIRST match. `/readimage`
 * wins over everything — the image is physically in the message and only a
 * vision-capable model can serve it. `/hardtask` then wins over `/quicktask`:
 * a hard task that lands on the cheap execution tier may fail outright,
 * while a quick task that lands on planning merely costs more, so the
 * misrouting cost is asymmetric and the capable end wins the tie. A latched
 * mode loses to a `/readimage` turn the same way, then resumes.
 */
const TURN_COMMANDS = [
  {
    key: 'readImage',
    field: 'readImageCommand',
    defaultName: DEFAULT_READ_IMAGE_COMMAND,
    role: 'vision',
    feature: 'read-image',
    reportLabel: 'Read-image command:',
    configureHint: 'set roles.vision.models to an image-capable model',
    registeredNote: 'Registered with attachment support, so images pass admission even on a text-only current model.',
    unregisteredNote: 'NOT registered (no commands service, or registration failed — see the startup log) — '
      + 'only plain-text gestures route; images still need a current model that accepts them.',
    description: 'Read attached images with the vision model: this message (and its turn) runs on the '
      + "manager's vision role, then the next message returns to the normal route. Accepts image attachments.",
    hint: 'question about the attached image(s)',
    usageHint: 'question',
    attachments: true,
  },
  {
    key: 'hardTask',
    field: 'hardTaskCommand',
    defaultName: DEFAULT_HARD_TASK_COMMAND,
    role: 'planning',
    feature: 'hard-task',
    reportLabel: 'Hard-task command:',
    configureHint: 'set roles.planning.models to the most capable model',
    registeredNote: 'Registered as a real command; a plain-text /name gesture switches the mode the same way.',
    unregisteredNote: 'NOT registered (no commands service, or registration failed — see the startup log); '
      + 'plain-text gestures still switch the mode, only the palette entry is missing.',
    description: 'Switch the session to the hard model: this message and every message after it runs on '
      + "the manager's planning role until the mode is turned off — the composer mode chip, or "
      + '/name off. Bare /name switches the mode without sending a message. Not plan mode — only '
      + 'the model changes (/plan is the plan-mode command). Text only — images belong to the '
      + 'read-image command.',
    hint: 'task that needs deep reasoning',
    usageHint: 'hard task or question',
    attachments: false,
    mode: true,
    modeId: 'hard',
  },
  {
    key: 'quickTask',
    field: 'quickTaskCommand',
    defaultName: DEFAULT_QUICK_TASK_COMMAND,
    role: 'execution',
    feature: 'quick-task',
    reportLabel: 'Quick-task command:',
    configureHint: 'set roles.execution.models to the model simple tasks should run on',
    registeredNote: 'Registered as a real command; a plain-text /name gesture switches the mode the same way.',
    unregisteredNote: 'NOT registered (no commands service, or registration failed — see the startup log); '
      + 'plain-text gestures still switch the mode, only the palette entry is missing.',
    description: 'Switch the session to the quick model: this message and every message after it runs on '
      + "the manager's execution role until the mode is turned off — the composer mode chip, or "
      + '/name off. Bare /name switches the mode without sending a message. Text only — images '
      + 'belong to the read-image command.',
    hint: 'simple task or question',
    usageHint: 'simple task or question',
    attachments: false,
    mode: true,
    modeId: 'quick',
  },
];

/**
 * The public DSH skill-name grammar and the `/name` gesture the harness scans
 * for in direct user text.
 *
 * Kept byte-identical to `@deepseek-ai/dsh-tool-skill`'s `SKILL_NAME` and
 * `SKILL_GESTURE` (dsh-tool-skill/lib/index.js): the manager must recognise
 * exactly the gestures the harness itself turns into a skill invocation.
 */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g;

/**
 * Message-authored model directives.
 *
 * A mention is deliberately ASCII-only: model and provider ids are ASCII in
 * the LLM catalog, and stopping before a non-ASCII character is what makes the
 * natural Chinese form `@kimi-k3.1-pro来执行` parse as `kimi-k3.1-pro`, not as
 * a different, non-existent id. The first slash separates an optional explicit
 * provider; later slashes belong to the model id.
 */
const MODEL_REFERENCE_SOURCE = '[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?';
const MODEL_REFERENCE = new RegExp(`^${MODEL_REFERENCE_SOURCE}$`);
const MODEL_MENTION = new RegExp(`@(${MODEL_REFERENCE_SOURCE})`, 'g');
const DIRECTIVE_PROJECTION_KEY = 'modelManagerDirectives';
const DIRECTIVE_MESSAGE_LIMIT = 128;

/** Role aliases accepted in direct user prose. English aliases require "model"
 * where a bare word such as "main" would be too easy to hit accidentally. */
const DIRECTIVE_ROLE_ALIAS = /(主模型|主要模型|理解模型|规划与推理|规划模型|推理模型|执行模型|视觉模型|图像识别模型|图像模型|\bmain\s+model\b|\bplanning(?:\s+model)?\b|\breasoning(?:\s+model)?\b|\bunderstanding\s+model\b|\bexecution(?:\s+model)?\b|\bvision(?:\s+model)?\b|\bimage\s+model\b)/gi;
const DIRECTIVE_USE_WORD = /使用|用|选用|指定|设置|设为|换成|切换为|改用|\buse\b|\bset\b|\bassign\b/i;
const DIRECTIVE_NEGATION = /不|别|勿|\bnot\b|\bdo\s+not\b|\bdon't\b/i;
const DIRECTIVE_CLEAR = /取消[^，。；,;.!?]*(?:固定|指定)|恢复(?:为|到|至)?自动(?:分配|路由)|(?:改|切)?回自动(?:分配|路由)|使用自动(?:分配|路由)|\bclear\b[^.!?]*\bpin\b|\b(?:use|return\s+to)\s+automatic(?:\s+role)?\s+routing\b|\breset\b[^.!?]*\bautomatic\b/i;

/**
 * Names of the skills one user message records, in order. Pure.
 *
 * `source.kind === 'skill-invocation'` is the canonical record of a user's
 * `/name` invocation (DSH's own validated injection). The `/name` gesture in
 * direct user text is scanned too, with the harness's exact grammar, so the
 * intent is visible to `agent/pre-step` in the same step that carries it —
 * before the injection exists and before any event is committed.
 */
function skillNamesOfMessage(message) {
  if (message === null || typeof message !== 'object') return [];
  const source = message.source;
  if (source?.kind === 'skill-invocation') {
    return typeof source.name === 'string' ? [source.name] : [];
  }
  if (source?.kind !== 'user') return [];
  const names = [];
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    for (const match of block.text.matchAll(SKILL_GESTURE)) {
      if (match[2] !== undefined) names.push(match[2]);
    }
  }
  return names;
}

/**
 * Names of the skills one durable event records, in event order. Pure, so both
 * the projection fold and the pre-step scan are unit-testable without a session.
 *
 * Three records count, because DSH writes each of them before the request it
 * influences:
 *   - a user-invoked skill's injected `user/message` (`source.kind ===
 *     'skill-invocation'`, `source.name`) — the canonical record;
 *   - the `/name` gesture in direct user text (the same message helper);
 *   - a model-invoked `skill` tool call (`tool/call`, name `skill`, JSON
 *     arguments), so "grill me on this" without a slash escalates on the next
 *     request of the same session.
 */
function skillNamesOfEvent(event) {
  if (event === null || typeof event !== 'object') return [];
  if (event.type === 'user/message') return skillNamesOfMessage(event.data);
  if (event.type === 'tool/call') {
    const data = event.data;
    if (data?.name !== 'skill' || typeof data.arguments !== 'string') return [];
    let args;
    try {
      args = JSON.parse(data.arguments);
    } catch {
      return [];
    }
    return typeof args?.name === 'string' ? [args.name] : [];
  }
  return [];
}

/**
 * Body of the bundled `/autoplan` skill, shipped beside this file.
 *
 * The skill is registered as a DSH runtime skill (`ctx.skills.register`) so
 * that installing this plugin is the whole install: the user types
 * `/autoplan <task>` and the harness injects the body like any other skill.
 * The body is read at apply time with the same self-package read the version
 * check already uses, so a bad install degrades to "skill not registered".
 */
const AUTOPLAN_SKILL_URL = new URL('../skills/autoplan/SKILL.md', import.meta.url);

/**
 * Parse a SKILL.md document's frontmatter and body. Pure.
 *
 * Deliberately minimal: the frontmatter must open the document with a `---`
 * line, close on a `---` line, and declare single-line `name:` and
 * `description:` values. Anything else — a missing fence, an invalid name, an
 * empty description or an empty body — yields `undefined`, and the caller
 * degrades to "not registered" instead of registering a malformed skill.
 * CRLF is tolerated so a Windows checkout still loads.
 */
function parseSkillMarkdown(text) {
  if (typeof text !== 'string') return undefined;
  const source = text.replace(/\r\n?/g, '\n');
  if (!source.startsWith('---\n')) return undefined;
  let fence = source.indexOf('\n---', 4);
  while (fence !== -1 && fence + 4 < source.length && source[fence + 4] !== '\n') {
    fence = source.indexOf('\n---', fence + 1);
  }
  if (fence === -1) return undefined;
  const frontmatter = source.slice(4, fence);
  // Trim both edges: a body that opens with spaces would render as a Markdown
  // code block in the harness's `<skill_instructions>` wrapper. Interior
  // whitespace is preserved (it carries the document's structure).
  const content = source.slice(fence + 4).trim();
  const name = /^name:\s*(.*)$/m.exec(frontmatter)?.[1]?.trim() ?? '';
  const description = /^description:\s*(.*)$/m.exec(frontmatter)?.[1]?.trim() ?? '';
  if (!SKILL_NAME.test(name) || description === '' || content === '') return undefined;
  return { name, description, content };
}

/**
 * The runtime skill definition for `/autoplan`, or `undefined`.
 *
 * Shape is what `@deepseek-ai/dsh-skill`'s `register()` accepts: the body
 * rides `content`, `source` is the display origin (this is a bundled provider,
 * matching the harness's own `bundled` skills), and both invocation flags are
 * on — a person can type `/autoplan`, and a model can load it through the
 * `skill` tool when the user asks for "plan and implement in one shot".
 */
function autoplanSkillDefinition() {
  let text;
  try {
    text = readFileSync(AUTOPLAN_SKILL_URL, 'utf8');
  } catch {
    return undefined;
  }
  const parsed = parseSkillMarkdown(text);
  if (parsed === undefined) return undefined;
  return {
    name: parsed.name,
    description: parsed.description,
    content: parsed.content,
    source: 'bundled',
    invocation: { modelInvocable: true, userInvocable: true },
  };
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Build the row schema.
 *
 * Kept inside a function so that nothing touches `z` unless the optional
 * dependency actually loaded.
 */
function buildConfigSchema(z) {
  const RouteSchema = z.object({
    provider: z.string().required(),
    model: z.string().required(),
    reasoningEffort: z.string(),
  });

  const RoleSchema = z.object({
    models: z.array(RouteSchema).default([]),
    note: z.string(),
  });

  const StrategySchema = z.object({
    mode: z.union([z.const('hybrid'), z.const('managed'), z.const('advisory')]).default('hybrid'),
    visionKeywords: z.array(z.string()).default(DEFAULT_VISION_KEYWORDS),
    planningKeywords: z.array(z.string()).default(DEFAULT_PLANNING_KEYWORDS),
    planningSkills: z.array(z.string()).default(DEFAULT_PLANNING_SKILLS),
    readImageCommand: z.string().default(DEFAULT_READ_IMAGE_COMMAND),
    quickTaskCommand: z.string().default(DEFAULT_QUICK_TASK_COMMAND),
    hardTaskCommand: z.string().default(DEFAULT_HARD_TASK_COMMAND),
    historyLimit: z.number().default(300),
    autoDelegate: z.union([z.const('off'), z.const('balanced'), z.const('eager')]).default('balanced'),
  });

  const UpdateSchema = z.object({
    enabled: z.boolean().default(true),
    registry: z.string().default(UPDATE_REGISTRY_DEFAULT),
    intervalHours: z.number().default(24),
  });

  /**
   * Row config.
   *
   * Every field is volatile so the client card can edit it through the shared
   * settings form and have the change apply without a remount. A volatile-only
   * save is committed in place *without* re-running `apply`, which is why
   * `attach()` listens on `loader/volatile-update` to re-read this config.
   */
  return z.object({
    /** Master switch: when false the manager observes and reports but never rewrites a route. */
    enabled: z.boolean().default(true).volatile(),
    /**
     * One selection strategy for every role (0.2.0). `first` treats each role's
     * ordered list as a failover chain: index 0 first, failures move down.
     * `round-robin` rotates across each role's list instead.
     */
    pick: z.union([z.const('first'), z.const('round-robin')]).default('first').volatile(),
    roles: z.object({
      main: RoleSchema.default({}),
      planning: RoleSchema.default({}),
      execution: RoleSchema.default({}),
      vision: RoleSchema.default({}),
    }).default({}).volatile(),
    strategy: StrategySchema.default({}).volatile(),
    /**
     * Automatic update check against the package registry. Checked once shortly
     * after boot, then on the interval; a newer release is logged, surfaced by
     * the `model_manager` tool (action "update") and reported by `routes`.
     */
    update: UpdateSchema.default({}).volatile(),
  });
}

/**
 * Row schema, or `undefined` when the optional schema dependency is missing or
 * incompatible.
 *
 * Built inside a guard on purpose: a module-evaluation failure here would fail
 * the loader entry and therefore startup, which is the one failure this plugin
 * must never cause. Without a schema cordis's `resolveConfig` passes the raw
 * config through and `readConfig` normalizes it — routing still works, only
 * schema validation and the auto-generated Settings page are skipped.
 */
let Config;
try {
  Config = z === undefined ? undefined : buildConfigSchema(z);
} catch {
  Config = undefined;
}
export { Config };

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Unwrap a volatile ref if the loader gave us one, else return the value. */
function readVal(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get();
    } catch {
      return undefined;
    }
  }
  return value;
}

/**
 * Normalize a keyword list.
 *
 * An absent list takes the built-in default; an explicit `[]` is honoured and
 * disables that classifier, which is the only way to switch one off.
 */
function asStringArray(value, fallback) {
  const raw = readVal(value);
  if (!Array.isArray(raw)) return fallback;
  return raw
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * Normalize the `planningSkills` list.
 *
 * Same shape as the keyword lists: an absent or malformed value takes the
 * built-in default, while an explicit `[]` is honoured and disables the
 * trigger. Names are lowercased (the DSH skill grammar is lowercase) and
 * non-kebab entries are dropped, so a typo can never match a session by
 * accident.
 */
function normalizeSkillNames(value) {
  const raw = readVal(value);
  if (!Array.isArray(raw)) return [...DEFAULT_PLANNING_SKILLS];
  const names = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const name = item.trim().toLowerCase();
    if (name === '' || !SKILL_NAME.test(name) || names.includes(name)) continue;
    names.push(name);
  }
  return names;
}

/**
 * Normalize a turn-command name (`strategy.readImageCommand` /
 * `strategy.quickTaskCommand` / `strategy.hardTaskCommand`).
 *
 * An absent or non-string value takes the command's built-in default (the
 * same fail-on philosophy as the keyword lists: a malformed value must not
 * silently switch a feature off). An explicit empty string is honoured and
 * disables both the command registration and the gesture scan. A name
 * outside the grammar logs a warning and disables the feature: it must be
 * kebab-case for the gesture scanner AND start with a letter for the command
 * registry's own `COMMAND_NAME`, so a name failing either could never be
 * invoked as a command — better to refuse it at config time than fail
 * registration at boot.
 */
const COMMAND_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function normalizeCommandName(value, warnings, field, fallback) {
  const raw = readVal(value);
  if (raw === undefined || raw === null || typeof raw !== 'string') return fallback;
  const name = raw.trim().toLowerCase();
  if (name === '') return '';
  if (!COMMAND_NAME.test(name)) {
    const featureLabels = { readImageCommand: 'read-image', quickTaskCommand: 'quick-task', hardTaskCommand: 'hard-task' };
    warnings?.push(`strategy.${field} "${raw}" is not a lowercase kebab-case name starting with a letter; the ${featureLabels[field] ?? field} command is disabled`);
    return '';
  }
  return name;
}

function normalizeReadImageCommand(value, warnings) {
  return normalizeCommandName(value, warnings, 'readImageCommand', DEFAULT_READ_IMAGE_COMMAND);
}

/** Normalize `strategy.quickTaskCommand` (0.7.1); see {@link normalizeCommandName}. */
function normalizeQuickTaskCommand(value, warnings) {
  return normalizeCommandName(value, warnings, 'quickTaskCommand', DEFAULT_QUICK_TASK_COMMAND);
}

/** Normalize `strategy.hardTaskCommand` (0.9.0); see {@link normalizeCommandName}. */
function normalizeHardTaskCommand(value, warnings) {
  return normalizeCommandName(value, warnings, 'hardTaskCommand', DEFAULT_HARD_TASK_COMMAND);
}

function normalizeRoute(raw) {
  const value = readVal(raw);
  if (value === null || typeof value !== 'object') return undefined;
  const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (provider === '' || model === '') return undefined;
  const effort = typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : '';
  return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) };
}

function unknownKeys(source, known) {
  const value = readVal(source);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value).filter((key) => !known.includes(key));
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

/** A strict semver-shaped version: `v?MAJOR.MINOR.PATCH[-prerelease][+build]`. */
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-((?:[0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Parse a semver-shaped version string.
 *
 * Both sides of the update comparison come from `package.json` fields (this
 * package's own and the registry packument's `dist-tags.latest`), so a strict
 * shape check is enough: anything else is reported unparseable rather than
 * guessed at.
 * @returns `{ major, minor, patch, prerelease }` or `undefined`.
 */
function parseVersion(input) {
  if (typeof input !== 'string') return undefined;
  const match = VERSION_RE.exec(input.trim());
  if (match === null) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined;
  }
  const prerelease = match[4] === undefined || match[4] === '' ? [] : match[4].split('.');
  return { major, minor, patch, prerelease };
}

/**
 * Compare two prerelease identifier lists per semver: numeric identifiers
 * compare numerically and sort below alphanumeric ones, alphanumeric compare
 * in ASCII order, and a shorter list sorts below a longer one when it is a
 * prefix of it. An empty list (no prerelease) sorts ABOVE any prerelease.
 */
function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  for (let index = 0; index < a.length || index < b.length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    } else if (xNumeric) return -1;
    else if (yNumeric) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Compare two version strings, semver-style including prereleases.
 * @returns `-1 | 0 | 1`, or `undefined` when either side does not parse.
 */
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === undefined || right === undefined) return undefined;
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** Cached own version, read from this package's `package.json`. `null` = unreadable. */
let cachedInstalledVersion;

/**
 * This package's own version, straight from its `package.json`.
 *
 * Read from the manifest next to `lib/index.js` rather than hardcoded, so a
 * git checkout, an npm install and a tarball install all report what actually
 * shipped — the version in `client.js` is a pinned fallback for the browser
 * only, and a packaging test keeps the two equal.
 * @returns {string | null}
 */
function installedVersion() {
  if (cachedInstalledVersion !== undefined) return cachedInstalledVersion;
  let version;
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof manifest.version === 'string' && manifest.version.trim() !== '') {
      version = manifest.version.trim();
    }
  } catch {
    version = undefined;
  }
  cachedInstalledVersion = version ?? null;
  return cachedInstalledVersion;
}

/**
 * The profile name this process booted, from the host's working directory
 * (`$DSH_HOME/profiles/<name>` per the harness's own docs), so the upgrade
 * command can be printed ready to paste. `undefined` when the layout does not
 * match; the command then shows a `<profile>` placeholder instead.
 */
function profileHint() {
  try {
    const segments = process.cwd().split(/[\\/]/).filter((segment) => segment !== '');
    const at = segments.lastIndexOf('profiles');
    if (at >= 0 && at + 1 < segments.length) return segments[at + 1];
  } catch {
    /* fall through to the placeholder */
  }
  return undefined;
}

/** An abort signal that fires after `ms`, on whatever abort API exists. */
function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal?.timeout === 'function') return AbortSignal.timeout(ms);
  } catch {
    /* fall through to the manual controller */
  }
  if (typeof AbortController !== 'function') return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort(new Error(`timed out after ${ms}ms`));
    } catch {
      controller.abort();
    }
  }, ms);
  if (typeof timer?.unref === 'function') timer.unref();
  return controller.signal;
}

/**
 * Sanitize a configured registry URL: trim, drop trailing slashes, and keep
 * only http(s) origins. Anything else falls back to the npm default.
 */
function sanitizeRegistry(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^https?:\/\//i.test(text)) return UPDATE_REGISTRY_DEFAULT;
  return text.replace(/\/+$/, '');
}

/**
 * Normalize `update.intervalHours`.
 *
 * Absent, malformed or negative values mean the 24h default; an explicit `0`
 * is honoured as "check at boot only" — `enabled: false` is the off switch.
 */
function normalizeIntervalHours(value) {
  const raw = readVal(value);
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 24;
  if (raw === 0) return 0;
  if (raw < 0) return 24;
  return raw;
}

/** Coerce raw row config into a total, always-usable shape. */
function readConfig(raw) {
  const warnings = [];
  const rolesRaw = readVal(raw?.roles) ?? {};
  const strategyRaw = readVal(raw?.strategy) ?? {};
  const updateRaw = readVal(raw?.update) ?? {};

  for (const key of unknownKeys(raw, KNOWN_TOP_KEYS)) warnings.push(`unknown config key "${key}" ignored`);
  for (const key of unknownKeys(rolesRaw, ROLE_NAMES)) warnings.push(`unknown role "${key}" ignored`);
  for (const key of ROLE_NAMES) {
    for (const bad of unknownKeys(readVal(rolesRaw?.[key]), KNOWN_ROLE_KEYS)) {
      warnings.push(bad === 'pick'
        ? `"roles.${key}.pick" moved to the top-level "pick" in 0.2.0; the per-role value is ignored`
        : `unknown key "roles.${key}.${bad}" ignored`);
    }
  }
  for (const key of unknownKeys(strategyRaw, KNOWN_STRATEGY_KEYS)) warnings.push(`unknown key "strategy.${key}" ignored`);
  for (const key of unknownKeys(updateRaw, KNOWN_UPDATE_KEYS)) warnings.push(`unknown key "update.${key}" ignored`);

  const readRole = (key) => {
    const role = readVal(rolesRaw?.[key]) ?? {};
    const rawModels = Array.isArray(role.models) ? role.models : [];
    const models = [];
    for (const route of rawModels.map(normalizeRoute).filter((entry) => entry !== undefined)) {
      // The list is a failover chain, not a bag of attempts. An exact duplicate
      // cannot be a meaningfully different route; keeping it only makes a
      // failure select the same provider/model again and, on DSH 0.3.x, can
      // loop forever because the failed route is anchored by value. Different
      // reasoning-effort settings remain distinct failover candidates.
      if (models.some((kept) => sameSelection(kept, route))) {
        const effort = route.reasoningEffort === undefined ? '' : ` (reasoningEffort ${route.reasoningEffort})`;
        warnings.push(`duplicate route ${route.provider}/${route.model}${effort} in roles.${key}.models ignored`);
        continue;
      }
      models.push(route);
    }
    for (const rawModel of rawModels) {
      for (const bad of unknownKeys(rawModel, KNOWN_ROUTE_KEYS)) {
        warnings.push(`unknown key "roles.${key}.models[].${bad}" ignored`
          + (bad === 'reasoning_effort' ? ' — the key is "reasoningEffort"' : ''));
      }
    }
    return {
      models,
      note: typeof role.note === 'string' && role.note.trim() !== '' ? role.note.trim() : undefined,
    };
  };

  const mode = strategyRaw.mode;
  const limit = strategyRaw.historyLimit;
  const autoDelegate = strategyRaw.autoDelegate;
  return {
    // Only an explicit `false` switches the manager off. A missing or malformed
    // value keeps it on, so a typo can never silently disable routing.
    enabled: readVal(raw?.enabled) !== false,
    // One strategy for every role; anything that is not 'round-robin' is 'first'.
    pick: readVal(raw?.pick) === 'round-robin' ? 'round-robin' : 'first',
    roles: Object.fromEntries(ROLE_NAMES.map((key) => [key, readRole(key)])),
    strategy: {
      mode: mode === 'managed' || mode === 'advisory' ? mode : 'hybrid',
      visionKeywords: asStringArray(strategyRaw.visionKeywords, DEFAULT_VISION_KEYWORDS),
      planningKeywords: asStringArray(strategyRaw.planningKeywords, DEFAULT_PLANNING_KEYWORDS),
      // Absent/malformed -> the grill defaults; explicit [] switches the
      // skill-to-planning escalation off.
      planningSkills: normalizeSkillNames(strategyRaw.planningSkills),
      // Absent/malformed -> 'readimage'; explicit '' switches the one-turn
      // vision command off; an invalid name warns and disables it.
      readImageCommand: normalizeReadImageCommand(strategyRaw.readImageCommand, warnings),
      // Absent/malformed -> 'quicktask'; explicit '' switches the quick mode's
      // command off (the latched mode then goes inert); an invalid name warns
      // and disables it.
      quickTaskCommand: normalizeQuickTaskCommand(strategyRaw.quickTaskCommand, warnings),
      // Absent/malformed -> 'hardtask'; explicit '' switches the hard mode's
      // command off (the latched mode then goes inert); an invalid name warns
      // and disables it.
      hardTaskCommand: normalizeHardTaskCommand(strategyRaw.hardTaskCommand, warnings),
      // Guard against a positive fraction flooring to 0, which would evict every
      // record immediately and silently disable usage tracking.
      historyLimit: Number.isFinite(limit) && limit > 0 ? Math.max(1, Math.floor(limit)) : 300,
      // The delegation-policy level; anything unrecognised falls back to the
      // default level rather than silently switching the policy off.
      autoDelegate: autoDelegate === 'off' || autoDelegate === 'eager' || autoDelegate === 'balanced'
        ? autoDelegate
        : 'balanced',
    },
    update: {
      // Same fail-on philosophy as the master switch: only explicit `false`
      // stops the checks.
      enabled: readVal(updateRaw.enabled) !== false,
      registry: sanitizeRegistry(readVal(updateRaw.registry)),
      // Absent/malformed -> 24h; explicit 0 -> boot-only checks.
      intervalHours: normalizeIntervalHours(updateRaw.intervalHours),
    },
    warnings,
  };
}

/** Best-effort logger; never throws, whatever the host provides. */
function makeLogger(ctx) {
  let logger;
  try {
    logger = typeof ctx?.logger === 'function' ? ctx.logger('model-manager') : undefined;
  } catch {
    logger = undefined;
  }
  return (level, message) => {
    const text = `[model-manager] ${message}`;
    try {
      if (logger && typeof logger[level] === 'function') {
        logger[level](text);
        return;
      }
    } catch {
      /* fall through to console */
    }
    try {
      if (level === 'error') console.error(text);
      else if (level === 'warn') console.warn(text);
      else console.log(text);
    } catch {
      /* nothing else we can do */
    }
  };
}

/** Run a probe against the live context, returning undefined instead of throwing. */
function probe(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * Whether an `llm` service exposes everything a Model check needs.
 *
 * Checked before the shared check function runs, so a composition without the
 * LLM service (or with a partial one) reports "unavailable" (HTTP 503 for the
 * route, a plain line for the tool) instead of surfacing a TypeError as a
 * route failure. `prepareCall` is only required when a real probe was
 * requested: listing and resolving a route must work on an adapter that cannot
 * generate.
 */
function llmServiceReady(llm, needPrepareCall) {
  if (llm === null || typeof llm !== 'object') return false;
  if (typeof llm.listProviders !== 'function') return false;
  if (typeof llm.listModels !== 'function') return false;
  if (typeof llm.resolveModelInfo !== 'function') return false;
  if (needPrepareCall === true && typeof llm.prepareCall !== 'function') return false;
  return true;
}

/** Whether plan mode is currently in force for an agent. Never throws. */
function planActive(ctx, agent) {
  const live = probe(() => {
    const controller = ctx.get('planMode');
    if (controller === undefined || typeof controller.get !== 'function') return undefined;
    const state = controller.get(agent);
    return state === undefined ? undefined : Boolean(state.pending ?? state.active);
  });
  if (live !== undefined) return live;
  const projected = probe(() => {
    const projections = ctx.get('sessionProjections');
    if (projections === undefined || typeof projections.stateOf !== 'function') return undefined;
    const state = projections.stateOf(agent.session, 'plan');
    return state === undefined ? undefined : Boolean(state.active);
  });
  return projected === undefined ? false : projected;
}

/**
 * The agent's model-selection surface, or `undefined`.
 *
 * DSH 0.2.x replaced the request-time model rewrite with an explicit selection
 * API: `agent.model.select()` assigns the route for the next step whose
 * preparation has not begun, while `agent/request` must preserve the route the
 * step already fixed — proposing another one aborts the turn. Feature-detecting
 * the surface keeps the 0.1.x rewrite path working on harnesses that never
 * shipped it.
 */
function selectionModelOf(agent) {
  const model = probe(() => agent?.model);
  return model !== undefined && typeof model.select === 'function' ? model : undefined;
}

/** Whether two route selections name the same provider, model and effort. */
function sameSelection(left, right) {
  if (left === undefined || right === undefined) return false;
  return left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? undefined) === (right.reasoningEffort ?? undefined);
}

/**
 * The planning skill named by a batch of pending user messages, or `undefined`.
 *
 * The inbox is the only place a new turn's text exists before its first step is
 * prepared — the harness appends `user/message` only when the step admits it,
 * which is after the route is fixed. Scanning the pending messages is therefore
 * what lets a `/grilling` gesture reach the FIRST request of its turn on a
 * harness that fixes the route at step preparation. Recognition uses the
 * harness's own `/name` grammar and only the configured planning skills match.
 */
function planningSkillInMessages(messages, wanted) {
  if (wanted.length === 0) return undefined;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.source?.kind !== 'user') continue;
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue;
      for (const match of block.text.matchAll(SKILL_GESTURE)) {
        const name = match[2];
        if (name !== undefined && wanted.includes(name)) return name;
      }
    }
  }
  return undefined;
}

/** Remove code examples before directive recognition, preserving non-code prose. */
function directiveVisibleText(text) {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
}

/** Map one recognised alias to its existing routing role. */
function directiveRoleOf(alias) {
  const value = alias.toLowerCase();
  if (value.includes('main')) return 'main';
  if (value.includes('planning') || value.includes('reasoning') || value.includes('understanding')) return 'planning';
  if (value.includes('execution')) return 'execution';
  if (value.includes('vision') || value.includes('image')) return 'vision';
  if (value.includes('主')) return 'main';
  if (value.includes('理解') || value.includes('规划') || value.includes('推理')) return 'planning';
  if (value.includes('执行')) return 'execution';
  return 'vision';
}

/**
 * Parse model assignments from direct user messages.
 *
 * The accepted shape is role + an explicit assignment verb + `@model` (a colon
 * also works), for example `主模型请使用@kimi-k3.1-pro来执行`. Splitting at each
 * role alias keeps `主模型…@a，理解模型…@b` unambiguous. A later assignment to
 * the same role wins in the caller's fold. Plain `@file` references, quoted
 * code, runtime messages, and delegation prompts have no effect.
 *
 * Returns patches in prose order: `{ role, reference }` or `{ role, clear: true }`.
 */
function modelDirectivesInMessages(messages) {
  const patches = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    // Only a person at the top-level composer is authoritative. In particular,
    // a model-authored subagent brief also uses source.kind=user in DSH and must
    // never silently create a session-level routing lock.
    if (message?.source?.kind !== 'user') continue;
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue;
      const text = directiveVisibleText(block.text);
      // Mask mentions before finding role aliases: @vision-cn and
      // @block-execution are model ids, not new role clauses. Replacement with
      // equal-width spaces preserves every original string index.
      const aliasText = text.replace(MODEL_MENTION, (mention) => ' '.repeat(mention.length));
      const aliases = [...aliasText.matchAll(DIRECTIVE_ROLE_ALIAS)];
      for (let index = 0; index < aliases.length; index += 1) {
        const match = aliases[index];
        const role = directiveRoleOf(match[1]);
        const start = (match.index ?? 0) + match[0].length;
        const end = aliases[index + 1]?.index ?? text.length;
        const segment = text.slice(start, end);
        const prefix = text.slice(0, match.index ?? 0);
        const clausePrefix = prefix.split(/[\n。；，,.!?;]/).at(-1) ?? '';
        MODEL_MENTION.lastIndex = 0;
        const mention = MODEL_MENTION.exec(segment);
        if (mention !== null) {
          const before = segment.slice(0, mention.index);
          // Chinese and English role-first forms: "主模型请使用@x",
          // "set the main model to @x", "main model: @x". If the mention
          // actually introduces the NEXT role ("… and @y as the planning
          // model"), fall through to this role's mention-first check instead.
          const roleFirst = DIRECTIVE_USE_WORD.test(before) || /[:：]\s*$/.test(before)
            || /\b(?:to|be|is|as)\s*$/i.test(before);
          if (roleFirst) {
            if (DIRECTIVE_NEGATION.test(before) || DIRECTIVE_NEGATION.test(clausePrefix)) continue;
            patches.push({ role, reference: mention[1] });
            continue;
          }
        }
        // English also commonly puts the mention first: "use @x as the main
        // model". Only a short connector may separate mention and role, so an
        // earlier role's @assignment can never be captured by the next role.
        MODEL_MENTION.lastIndex = 0;
        let earlier;
        let candidate;
        while ((candidate = MODEL_MENTION.exec(prefix)) !== null) earlier = candidate;
        if (earlier !== undefined) {
          const connector = prefix.slice(earlier.index + earlier[0].length);
          const before = prefix.slice(0, earlier.index);
          if (/^\s*(?:as|for|to)(?:\s+the)?\s*$/i.test(connector)
            && DIRECTIVE_USE_WORD.test(before) && !DIRECTIVE_NEGATION.test(before)) {
            patches.push({ role, reference: earlier[1] });
            continue;
          }
        }
        if (DIRECTIVE_CLEAR.test(segment)) patches.push({ role, clear: true });
      }
      if (aliases.length === 0 && /所有模型|全部模型|\ball\s+models\b/i.test(text)
        && DIRECTIVE_CLEAR.test(text)) {
        for (const role of ROLE_NAMES) patches.push({ role, clear: true });
      }
      if (patches.length >= DIRECTIVE_MESSAGE_LIMIT) return patches.slice(0, DIRECTIVE_MESSAGE_LIMIT);
    }
  }
  return patches;
}

/** Canonical, projection-safe directive state. */
function normalizeDirectiveState(value) {
  if (value === null || typeof value !== 'object' || value.pins === null || typeof value.pins !== 'object') {
    throw new Error('expected an object with a pins object');
  }
  const pins = {};
  for (const role of ROLE_NAMES) {
    const candidate = value.pins[role];
    if (candidate === undefined) continue;
    if (candidate === null || typeof candidate !== 'object'
      || typeof candidate.reference !== 'string' || !MODEL_REFERENCE.test(candidate.reference)) {
      throw new Error(`pins.${role}: expected a valid model reference`);
    }
    pins[role] = { reference: candidate.reference };
  }
  return {
    pins,
    // Projection-only provenance: delegated prompts are not user-authoritative,
    // except for the inherited prefix of a fork, which contains the person's
    // original session messages and must replay its directives.
    topLevel: value.topLevel !== false,
    inherited: Number.isSafeInteger(value.inherited) && value.inherited >= 0 ? value.inherited : 0,
  };
}

/** Apply live or durable patches without mutating the input state. */
function applyDirectivePatches(state, patches) {
  let next = state;
  for (const patch of patches) {
    if (!ROLE_NAMES.includes(patch?.role)) continue;
    const previous = next.pins[patch.role];
    if (patch.clear === true) {
      if (previous === undefined) continue;
      const pins = { ...next.pins };
      delete pins[patch.role];
      next = { ...next, pins };
      continue;
    }
    if (typeof patch.reference !== 'string' || !MODEL_REFERENCE.test(patch.reference)) continue;
    if (previous?.reference === patch.reference) continue;
    next = { ...next, pins: { ...next.pins, [patch.role]: { reference: patch.reference } } };
  }
  return next;
}

/** Split `@provider/model`; a bare reference has no provider component. */
function directiveReferenceParts(reference) {
  const slash = reference.indexOf('/');
  if (slash <= 0 || slash === reference.length - 1) return { model: reference };
  return { provider: reference.slice(0, slash), model: reference.slice(slash + 1) };
}

/**
 * Resolve one raw reference against the synchronous catalog snapshot.
 *
 * Qualified references are exact and never need a model-list request. Bare ids
 * must be unique. While discovery is incomplete, a configured role route is a
 * deterministic provider hint; a catalog-only match waits for a complete scan
 * rather than guessing. No branch ever picks the first of several providers.
 */
function resolveModelDirective(directive, snapshot) {
  const reference = directive.reference;
  const { provider, model } = directiveReferenceParts(reference);
  const routes = Array.isArray(snapshot?.routes) ? snapshot.routes : [];
  const providers = snapshot?.providers;
  if (provider !== undefined) {
    if (providers instanceof Set && !providers.has(provider)) {
      return { status: 'unknown-provider', reference };
    }
    const configured = routes.find((route) => route.provider === provider && route.model === model);
    return { status: 'ok', reference, route: configured ?? { provider, model } };
  }
  const matches = [];
  const seen = new Set();
  for (const route of routes) {
    if (route.model !== model) continue;
    const key = routeKey(route);
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push(route);
  }
  if (matches.length > 1) return { status: 'ambiguous', reference, matches };
  if (matches.length === 1) {
    if (providers instanceof Set && !providers.has(matches[0].provider)) {
      return { status: 'unknown-provider', reference };
    }
    if (snapshot?.complete === true || snapshot?.configured?.has?.(routeKey(matches[0]))) {
      return { status: 'ok', reference, route: matches[0] };
    }
    return { status: 'unresolved', reference, matches };
  }
  return { status: snapshot?.complete === true ? 'unknown' : 'unresolved', reference, matches: [] };
}

/**
 * Whether a batch of user messages carries a given command's gesture. Pure.
 *
 * Recognition uses the harness's own `/name` grammar (the same word-boundary
 * shape tool-skill scans), so `/readimage`, `/quicktask` or `/hardtask` reads as a gesture
 * wherever it sits in the sentence while file paths and fractions never match.
 * Only direct user text counts — no other source can forge the gesture. The
 * command handlers forward the original line, token included, so the claimed
 * message they queue carries the gesture into the routing seams below.
 */
function commandGestureInMessages(messages, command) {
  if (typeof command !== 'string' || command === '') return false;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.source?.kind !== 'user') continue;
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue;
      for (const match of block.text.matchAll(SKILL_GESTURE)) {
        if (match[2] === command) return true;
      }
    }
  }
  return false;
}

/**
 * The argument text that follows a command's gesture in a batch of user
 * messages, or `undefined` when the gesture is absent. Pure.
 *
 * The mode commands read exactly one argument — `off` — and only a bare
 * `off` on the SAME line as the token counts: `/hardtask off` exits the
 * mode, while `/hardtask remind me to turn it off tomorrow` does not (the
 * remainder is not the word `off`). The scan reuses the gesture grammar, so
 * recognition stays byte-identical to the harness's own.
 */
function commandArgumentAfter(messages, command) {
  if (typeof command !== 'string' || command === '') return undefined;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.source?.kind !== 'user') continue;
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue;
      for (const match of block.text.matchAll(SKILL_GESTURE)) {
        if (match[2] !== command) continue;
        const after = block.text.slice(match.index + match[0].length);
        // Only the remainder of the gesture's own line is an argument; a
        // token standing alone at a line end has none.
        const line = after.split(/\r?\n/, 1)[0];
        const argument = line.trim().toLowerCase();
        return argument === '' ? undefined : argument;
      }
    }
  }
  return undefined;
}

/**
 * The 0.7.0 export name for {@link commandGestureInMessages}, kept stable for
 * the read-image test surface; the function itself is command-agnostic.
 */
const readImageGestureInMessages = commandGestureInMessages;

/**
 * Find the delegating parent of a child session.
 *
 * DSH 0.2.1-rc.3 removed `AgentRegistry.isOwnedBy` (subagent-runtime-ownership
 * guide): Activations own runtime tree membership, and the documented lineage
 * read is the child's durable `session.header.parentSession` (the direct
 * creator) resolved through the live registry. Ordinary forks also carry
 * `parentSession`, but every caller reaches here for subagent-origin sessions,
 * so the header names the delegating parent by construction. The 0.1.x–0.2.1-rc.2
 * ownership scan stays as the fallback: old hosts never wrote the header for
 * delegated children, and removal of `isOwnedBy` is feature-detected, not
 * version-gated.
 */
function findParent(ctx, childId) {
  return probe(() => {
    const agents = ctx.get('agents');
    if (agents === undefined) return undefined;
    if (typeof agents.get === 'function') {
      const parentId = probe(() => agents.get(childId)?.session?.header?.parentSession);
      if (typeof parentId === 'string' && parentId !== childId) {
        return probe(() => agents.get(parentId));
      }
    }
    if (typeof agents.list !== 'function' || typeof agents.isOwnedBy !== 'function') return undefined;
    return agents.list().find((candidate) => {
      if (candidate.id === childId) return false;
      try {
        return agents.isOwnedBy(childId, candidate) === true;
      } catch {
        return false;
      }
    });
  });
}

/**
 * The parent named by a `subagent/start` runInfo, when the host publishes one
 * (DSH 0.2.1-rc.3+). Resolving it through the live registry keeps the eager
 * directive snapshot independent of the child agent's registration timing;
 * `findParent` remains the fallback for older runInfo shapes.
 */
function parentAgentOfRunInfo(ctx, info) {
  return probe(() => {
    const parentId = info?.parentSessionId;
    if (typeof parentId !== 'string' || parentId === info?.id) return undefined;
    const agents = ctx.get('agents');
    if (agents === undefined || typeof agents.get !== 'function') return undefined;
    return agents.get(parentId);
  });
}

/**
 * The route a delegating parent actually passes to a child.
 *
 * Mirrors DSH's own `parentAgentOptionsForDelegation`: after request-time
 * selection the parent's **latest request header** owns provider and model, and
 * creation options are only the pre-first-request fallback. Comparing against
 * `parent.options` instead would misread a manager-rewritten parent as an
 * explicit child choice and silently disable routing.
 */
function effectiveRouteOf(agent) {
  const fromHeader = probe(() => {
    const config = agent.session?.requestHeader?.()?.config;
    if (config === undefined) return undefined;
    return config.provider !== undefined && config.model !== undefined
      ? { provider: config.provider, model: config.model }
      : undefined;
  });
  if (fromHeader !== undefined) return fromHeader;
  return probe(() => {
    const options = agent.options;
    if (options === undefined) return undefined;
    return options.provider !== undefined && options.model !== undefined
      ? { provider: options.provider, model: options.model }
      : undefined;
  });
}

/**
 * Read the routes the delegation tool will accept.
 *
 * DSH 0.3+ exposes `subagentModelSelection.allowedRoutes()` — `undefined` when
 * the setting is disabled, `AllowedModelRoute[]` otherwise, and it *throws*
 * INVALID_MODEL_SELECTION_SETTINGS for an enabled-but-malformed setting. DSH
 * 0.2.x exposes `current()` → `{ enabled, allowedModels }`, which *throws* when
 * model selection is enabled with an empty allow-list. Both throws are
 * configuration problems and must not be reported as a missing service.
 * Returns `{ unavailable: true }` only when the composition has no such service
 * (or its shape is neither API).
 */
function readAllowList(ctx) {
  const selection = probe(() => ctx.get('subagentModelSelection'));
  if (selection === undefined) return { unavailable: true };
  if (typeof selection.allowedRoutes === 'function') {
    let routes;
    try {
      routes = selection.allowedRoutes();
    } catch (error) {
      return { error: String(error?.message ?? error) };
    }
    if (routes === undefined) return { enabled: false, allowed: [] };
    if (!Array.isArray(routes)) return { unavailable: true };
    return {
      enabled: true,
      allowed: routes
        .filter((route) => route && typeof route.provider === 'string' && typeof route.model === 'string')
        .map((route) => ({ provider: route.provider, model: route.model })),
    };
  }
  if (typeof selection.current !== 'function') return { unavailable: true };
  let current;
  try {
    current = selection.current();
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
  if (current === null || typeof current !== 'object') return { unavailable: true };
  const routes = Array.isArray(current.allowedModels) ? current.allowedModels : [];
  return {
    enabled: current.enabled === true,
    allowed: routes
      .filter((route) => route && typeof route.provider === 'string' && typeof route.model === 'string')
      .map((route) => ({ provider: route.provider, model: route.model })),
  };
}

const routeKey = (route) => `${route.provider}\u0000${route.model}`;

/**
 * Apply a role route to a resolved call config.
 *
 * Switching route drops an inherited adapter-owned reasoning effort, because the
 * destination model may not accept the previous one and `prepareCall` rejects
 * unsupported explicit efforts rather than clamping. An effort named by the role
 * is applied instead.
 */
function applyRoute(resolved, route) {
  const sameRoute = resolved.provider === route.provider && resolved.model === route.model;
  const effort = route.reasoningEffort;
  if (sameRoute && effort === undefined) return resolved;
  const { reasoningEffort: inherited, ...rest } = resolved;
  void inherited;
  return {
    ...(sameRoute ? resolved : rest),
    provider: route.provider,
    model: route.model,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  };
}

const shortId = (id) => String(id ?? '').slice(0, 10).padEnd(10);

const quoteLabel = (label) => {
  if (typeof label !== 'string' || label.trim() === '') return '(unlabelled)';
  const text = label.trim().replace(/\s+/g, ' ').replace(/"/g, "'");
  return text.length > 42 ? `"${text.slice(0, 41)}…"` : `"${text}"`;
};

/**
 * Key of a failover cursor: per (session, role), never per session alone.
 *
 * A session can serve different roles over its life — plan mode moves the
 * top-level agent between `main` and `planning` on every request — and the
 * roles' chains are independent lists. Keying by session only let one role's
 * wear push every other role off its first model.
 */
const failoverKey = (sessionId, role) => `${sessionId}::${role}`;

/**
 * Build a keyword matcher.
 *
 * Anchored with a **leading** word boundary only: that stops `spec` matching
 * `inspect`, while still letting `screenshot` match `screenshots`.
 */
function keywordMatcher(keywords) {
  const patterns = [];
  for (const keyword of keywords) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`\\b${escaped}`, 'i');
    patterns.push(pattern);
  }
  return (text) => patterns.some((pattern) => pattern.test(text));
}

// ---------------------------------------------------------------------------
// Delegation policy text
// ---------------------------------------------------------------------------

/**
 * Render the model-facing delegation policy for one level.
 *
 * Pure on purpose: the decision *whether* to render (config, agent lineage,
 * tool availability) lives in the engine's `delegationPolicy`, so this text is
 * directly unit-testable and the engine only ever swaps the level, the
 * available tool names, and which tiers actually have models behind the labels
 * it teaches — a tier with no configured route is never advertised.
 *
 * @param {'balanced' | 'eager'} level - the policy level.
 * @param {string[]} toolNames - delegation tools the target agent actually has.
 * @param {{ planning?: boolean, vision?: boolean, routed?: boolean }} [opts]
 *        `planning` / `vision`: whether that tier has models to route to (both
 *        default to true, so a bare caller keeps the full text). `routed`:
 *        whether a label can actually change the model — false under
 *        `advisory`, where warning about `provider`/`model` would be noise
 *        because nothing is routed at all.
 * @returns {string} the policy, or `''` when there is nothing to say.
 */
function delegationPolicyText(level, toolNames, opts) {
  const has = (name) => toolNames.includes(name);
  const subagent = has('subagent') || has('subagent_fork');
  if (!subagent) return '';
  const planning = opts?.planning !== false;
  const vision = opts?.vision !== false;
  const routed = opts?.routed !== false;
  const fork = has('subagent_fork')
    ? (has('subagent')
      ? ' Prefer `subagent` with a self-contained brief for units that only need a few'
        + ' facts — a fork re-reads the entire conversation on every one of its steps, so in a'
        + ' long session it costs far more input tokens than a tight brief. Reserve'
        + ' `subagent_fork` for units that genuinely need the whole discussion (e.g. an'
        + ' initial plan).'
      : ' Prefer `subagent_fork` when a unit needs this conversation\'s own context.')
    : '';
  const subagentTool = has('subagent') ? '`subagent`' : '`subagent_fork`';
  const planTag = planning ? ' as a `plan:` unit' : ' to a delegation';
  const head = level === 'eager'
    ? [
      '## Delegation policy (model-manager, eager)',
      '',
      'You are the orchestrator: decomposition, dispatch, and synthesis are your job, and',
      'nearly all substantive work — research, analysis, implementation, review, verification —',
      'belongs in delegations.',
      '',
      `- Decompose the request into self-contained units before doing anything else, the`,
      `  decomposition itself going out${planTag}, and dispatch them as ${subagentTool}`,
      `  delegations, several in a single message when they are independent.${fork}`,
      '- Do work yourself only when no delegation can carry it: a single trivial step, or an',
      '  action that requires this session\'s interactive tools (approvals, user questions).',
      '- Small mechanical units — lookups, formatting, single-file edits, quick verifications —',
      '  belong on the execution tier: label them plain (no prefix) and they run on the fast,',
      '  cheap execution models, so dispatch them instead of spending main-model turns on them.',
      '- Collect results as delegations finish, verify each one, re-delegate what missed, and',
      '  synthesize the final answer from what came back.',
    ]
    : [
      '## Delegation policy (model-manager, balanced)',
      '',
      'Default to solving substantive work through subagents instead of doing it all yourself.',
      '',
      '- Plan first: when a task touches 3 or more files, spans 2 or more independent areas,',
      `  or needs 4 or more tool calls, delegate the decomposition itself${planTag}, then`,
      '  dispatch the units it returned together in a single message.',
      `- Dispatch each independent unit as a ${subagentTool} delegation, all of them together`,
      `  in one message — and continue useful work while they run.${fork}`,
      '  If you are about to edit a second independent area yourself, delegate it instead.',
      '- Keep for yourself only: coordination, edits confined to a single file, decisions that',
      '  need the user, and the final synthesis of every result.',
      '- Small mechanical units — lookups, formatting, single-file edits, quick verifications —',
      '  belong on the execution tier: label them plain (no prefix) and they run on the fast,',
      '  cheap execution models, so dispatch them instead of spending main-model turns on them.',
      '- Verify what delegations return before presenting it as done; re-delegate or fix',
      '  yourself when a result misses.',
    ];
  const tierLines = [
    planning
      ? '- `plan:` — the unit has to be thought through before it is done: design, analysis,'
        + '\n  research, decomposition, review, trade-offs.'
      : '',
    vision
      ? '- `vision:` — the unit reads images, screenshots, diagrams, or OCRs a picture.'
      : '',
    '- plain — mechanical execution: edits, lookups, formatting, straightforward commands.',
  ].filter(Boolean);
  const taught = [planning ? '`plan:`' : '', vision ? '`vision:`' : ''].filter(Boolean).join('/');
  const matchLines = [];
  if (planning && vision) {
    matchLines.push(
      '- A leading prefix decides the tier; a label without one falls back to keyword',
      '  matching, and a keyword label that fits both tiers goes to `vision`.',
    );
  } else if (planning || vision) {
    matchLines.push(
      '- A leading prefix decides the tier; a label without one falls back to keyword matching.',
    );
  }
  if ((planning || vision) && routed) {
    matchLines.push(
      `- Omit \`provider\` and \`model\` on ${taught} units — a route named explicitly`,
      '  on the delegation overrides the tier.',
    );
  }
  return [
    ...head,
    '',
    'Label each delegation by the kind of work it carries — the label picks the model:',
    ...tierLines,
    ...matchLines,
    '- Never invent results for delegations that have not answered; wait for or collect them.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

function createEngine(initialConfig, ctx, log, rawConfig) {
  /**
   * Live config. Reassigned when the harness commits a volatile-only Settings
   * edit: the loader applies those in place and returns *before* re-running
   * `apply`, so without this re-read the Settings page would save successfully
   * while routing kept its boot-time values until the next restart.
   */
  let config = initialConfig;
  /** child session id -> catalog facts */
  const catalog = new Map();
  /** session id -> last observed route decision (insertion-ordered, LRU-refreshed) */
  const usage = new Map();
  /**
   * session id -> route key this manager itself applied.
   *
   * Deliberately separate from `usage`, which is LRU-capped by `historyLimit`.
   * If ownership lived only there, lowering the limit would evict a record and
   * the manager would afterwards misreport its own route as an explicit caller
   * choice and stop managing that child permanently.
   */
  const managerApplied = new Map();

  /**
   * session id -> route key this manager last assigned through
   * `agent.model.select()` (the DSH 0.2.x selection path).
   *
   * A selected route is recorded in the session log exactly like a composer
   * pick, so ownership has to be remembered here for report origin and for the
   * separate explicit-child inheritance safeguard. It is not a top-level veto.
   */
  const managerSelected = new Map();
  const roundRobin = new Map();
  /** child session id -> in-flight single-child lookup, to coalesce bursts */
  const childLookups = new Map();
  /**
   * session id -> how far down its role's ordered model list a failure has
   * pushed it.
   *
   * Only `agent/request-error` advances this, so a request can never
   * double-advance. The list order IS the failover order: index 0 is tried
   * first, and each genuine provider failure moves one step down.
   */
  const failover = new Map();
  /** session id -> `{ key: '<turn>:<step>', switches }`, the per-step budget. */
  const stepSwitches = new Map();
  /**
   * session id -> facts for the automatic continuation that resumes a task
   * after a DSH 0.2.x failover. The failed step's route is fixed at
   * preparation, so the manager selects the next route and then sends one
   * continuation message once the failed turn reaches idle (agent/status).
   */
  const failoverContinuations = new Map();
  /** session id -> automatic continuations spent since the last success or human prompt. */
  const autoContinueSpent = new Map();

  /**
   * Direct user patches not yet guaranteed to be in the durable projection.
   * Rebased onto the latest projection on every read, so replay cannot erase a
   * newer live choice and a restart reconstructs exactly the same raw intent.
   */
  const liveDirectivePatches = new Map();
  /** child session id -> last inherited state, for a child outliving its parent. */
  const inheritedDirectiveFallbacks = new Map();
  /** Throttle unresolved/ambiguous directive warnings per session and role. */
  const directiveWarnings = new Map();

  /** Synchronous model-catalog snapshot used at the claim boundary. */
  let discoveredRoutes = [];
  let discoveredProviders;
  let catalogComplete = false;
  let catalogGeneration = 0;
  let catalogRefresh;

  /**
   * The `tools` service, captured when its injection resolves, so the
   * delegation-policy section can ask which delegation tools an assembly's
   * scope actually sees (`tools.get(name, scope)`) — the same probe
   * dsh-tool-subagent's own prompt section uses.
   */
  let toolsService;

  /**
   * Whether the bundled `/autoplan` runtime skill was registered. Surfaced by
   * the `routes` action so an operator can tell "the skill exists" from "this
   * composition has no skills service, or the shipped SKILL.md is broken".
   */
  let autoplanRegistered = false;

  /**
   * The `commands` service, captured when its injection resolves, plus the
   * live registrations of the turn commands (one-turn and mode).
   * `commandRegistrations` maps
   * each TURN_COMMANDS key to `{ name, dispose }` — the name actually
   * registered ('' when none) — so a volatile Settings save that renames a
   * command can dispose the old registration and arm the new one, and
   * `routes` can tell "configured" from "registered in this composition".
   */
  let commandsService;
  const commandRegistrations = new Map();
  /**
   * TURN_COMMANDS key -> the colliding name already warned about, so an
   * unchanged volatile save does not repeat the collision warning.
   */
  const commandCollisionWarned = new Map();

  /**
   * The sticky quick/hard mode, per top-level session (0.10.0).
   *
   * `sessionModes` maps a session id to `{ command, restore, turn }` while a
   * mode is latched: `command` is the TURN_COMMANDS descriptor whose role
   * every turn of that session now runs on, `restore` is the composer pick
   * remembered at latch time (handed back when the mode ends, newest pick
   * wins), and `turn` is the turn that latched it (for the report). A latch
   * of the other mode REPLACES the entry — switching, not stacking.
   *
   * Durability goes through the log: every change appends a
   * `model-manager/mode` event (immediately from the command handler, which
   * runs outside any open turn; from a routing seam the append is reentrant
   * and is queued in `modeEventQueue` for the next pre-step boundary, the
   * same edge plan mode uses). The `modelManagerMode` projection folds those
   * events, so the composer button and a restarted engine both read the mode
   * back. In-memory state is the live truth for routing; the projection is
   * consulted only for lazy restore.
   */
  const sessionModes = new Map();
  /** Session id -> the `{ mode }` event waiting for a safe append boundary. */
  const modeEventQueue = new Map();

  /**
   * Latest update-check outcome. Statuses: `idle` (not yet checked), `checking`,
   * `ok` (up to date), `available` (a newer release exists), `error` (the check
   * failed), `disabled` (checks switched off in config).
   */
  let updateState = { status: 'idle' };

  /** Coalesces concurrent update checks. */
  let updateInFlight;

  /** Fallback timer handles for the update schedule, cleared when re-armed. */
  let updateTimers = [];

  const roleOf = (key) => config.roles[key];

  let visionMatch = keywordMatcher(config.strategy.visionKeywords);
  let planningMatch = keywordMatcher(config.strategy.planningKeywords);

  /** Refresh the asynchronous half of the bare-model resolver. */
  function refreshModelCatalog(force = false) {
    if (catalogRefresh !== undefined && !force) return catalogRefresh;
    const generation = ++catalogGeneration;
    catalogComplete = false;
    catalogRefresh = (async () => {
      const llm = probe(() => ctx.get('llm'));
      if (llm === undefined || typeof llm.listProviders !== 'function'
        || typeof llm.listModels !== 'function') return;
      const providers = probe(() => llm.listProviders());
      if (!Array.isArray(providers)) return;
      // Publish provider ownership synchronously with the refresh, so a
      // qualified route for a removed provider stops resolving immediately.
      discoveredProviders = new Set(providers.map((provider) => provider?.id).filter((id) => typeof id === 'string'));
      const results = await Promise.all(providers.map(async (provider) => {
        try {
          const models = await llm.listModels(provider.id);
          return {
            ok: true,
            routes: (Array.isArray(models) ? models : [])
              .filter((model) => typeof model?.id === 'string' && model.id !== '')
              .map((model) => ({ provider: provider.id, model: model.id })),
          };
        } catch (error) {
          return { ok: false, provider: provider.id, error };
        }
      }));
      // A slower, older discovery must never overwrite a newer adapter event.
      if (generation !== catalogGeneration) return;
      discoveredRoutes = results.filter((result) => result.ok).flatMap((result) => result.routes);
      catalogComplete = results.every((result) => result.ok);
      const failures = results.filter((result) => !result.ok);
      if (failures.length > 0) {
        log('warn', `model catalog incomplete; bare @model directives in unresolved providers will not be guessed: `
          + failures.map((result) => `${result.provider} (${result.error?.message ?? result.error})`).join('; '));
      }
    })().catch((error) => {
      if (generation === catalogGeneration) {
        catalogComplete = false;
        log('warn', `model catalog refresh failed: ${error?.message ?? error}`);
      }
    }).finally(() => {
      if (generation === catalogGeneration) catalogRefresh = undefined;
    });
    return catalogRefresh;
  }

  /** All synchronously known routes, plus which ones came from role config. */
  function directiveCatalogSnapshot(agent) {
    const configured = new Set();
    const byKey = new Map();
    for (const role of ROLE_NAMES) {
      for (const route of config.roles[role]?.models ?? []) {
        configured.add(routeKey(route));
        byKey.set(routeKey(route), route);
      }
    }
    for (const route of discoveredRoutes) {
      // Role config is more specific than discovery: it may carry an explicit
      // reasoningEffort that the catalog does not advertise on this entry.
      if (!byKey.has(routeKey(route))) byKey.set(routeKey(route), route);
    }
    // A route already running in this session is also a safe, exact hint when
    // the catalog is cold. It is not marked configured, so a partial discovery
    // still cannot turn it into an arbitrary bare-id choice.
    for (const route of [probe(() => agent?.options), effectiveRouteOf(agent)]) {
      if (route?.provider !== undefined && route?.model !== undefined) {
        byKey.set(routeKey(route), { provider: route.provider, model: route.model,
          ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) });
      }
    }
    return {
      routes: [...byKey.values()],
      providers: discoveredProviders,
      configured,
      complete: catalogComplete,
    };
  }

  /** This session's own directives, before inheritance from a parent. */
  function ownDirectiveState(agent) {
    const projected = probe(() => projections?.stateOf?.(agent?.session, DIRECTIVE_PROJECTION_KEY));
    let state = projected === undefined ? { pins: {} } : normalizeDirectiveState(projected);
    const patches = liveDirectivePatches.get(agent?.id);
    if (patches !== undefined) state = applyDirectivePatches(state, [...patches.values()]);
    return state;
  }

  /**
   * Merge root-to-child directive state. A child inherits its parent's pins;
   * the inherited event prefix of a fork also replays the person's original
   * directives. Model-authored child prompts add no new pins. Lookup is bounded
   * and cycle-safe.
   */
  function directiveStateFor(agent) {
    const isSubagent = probe(() => agent?.session?.header?.origin === 'subagent') === true;
    const directParent = isSubagent && typeof agent?.id === 'string' ? findParent(ctx, agent.id) : undefined;
    const chain = [];
    const seen = new Set();
    let current = agent;
    for (let depth = 0; current !== undefined && depth < 32; depth += 1) {
      const id = typeof current?.id === 'string' ? current.id : undefined;
      if (id === undefined || seen.has(id)) break;
      seen.add(id);
      chain.unshift(ownDirectiveState(current));
      if (probe(() => current?.session?.header?.origin === 'subagent') !== true) break;
      current = findParent(ctx, id);
    }
    if (directParent !== undefined) {
      // chain is root → … → parent → child. The live ancestors are authoritative:
      // a fork's replayed older pin must not override a later parent update/clear.
      const inherited = { pins: {} };
      for (const state of chain.slice(0, -1)) {
        Object.assign(inherited.pins, state.pins);
      }
      inheritedDirectiveFallbacks.set(agent.id, inherited);
      return inherited;
    }
    if (isSubagent) {
      const inherited = inheritedDirectiveFallbacks.get(agent.id);
      if (inherited !== undefined) {
        // The last live-parent snapshot also outranks the fork's older replay,
        // and unlike a merge it preserves a parent's later CLEAR (absence).
        return inherited;
      }
    }
    // No live parent and no snapshot: a fork can still reconstruct its original
    // inherited prefix. Ordinary top-level sessions take this path as well.
    const merged = { pins: {} };
    for (const state of chain) {
      Object.assign(merged.pins, state.pins);
    }
    return merged;
  }

  /** Resolve the active pin for one role, or undefined when it is automatic. */
  function directiveForRole(agent, role) {
    const directive = directiveStateFor(agent).pins[role];
    if (directive === undefined) return undefined;
    return resolveModelDirective(directive, directiveCatalogSnapshot(agent));
  }

  /** Explain a bad directive without throwing or selecting another model. */
  function noteDirectiveProblem(agent, role, directive) {
    if (directive === undefined || directive.status === 'ok') return;
    const detail = directive.status === 'ambiguous'
      ? `ambiguous; use @provider/model (${directive.matches.map((route) => `${route.provider}/${route.model}`).join(', ')})`
      : directive.status === 'unknown-provider'
        ? 'provider is not registered'
        : directive.status === 'unknown'
          ? 'model id is not advertised; use an exact catalog id or @provider/model'
          : 'model catalog is incomplete; use @provider/model or retry after discovery';
    const key = `${agent?.id}::${role}::${directive.reference}::${directive.status}`;
    if (directiveWarnings.get(key) === true) return;
    directiveWarnings.set(key, true);
    while (directiveWarnings.size > MANAGER_APPLIED_LIMIT) {
      const oldest = directiveWarnings.keys().next().value;
      if (oldest === undefined) break;
      directiveWarnings.delete(oldest);
    }
    log('warn', `message directive ${role}=@${directive.reference} cannot be applied: ${detail}; `
      + 'the current route is preserved and no automatic failover is attempted for that role');
  }

  /** Record direct-user patches before the first request of their step. */
  function observeModelDirectives(agent, messages) {
    const patches = modelDirectivesInMessages(messages);
    if (patches.length === 0 || typeof agent?.id !== 'string') return;
    let owned = liveDirectivePatches.get(agent.id);
    if (owned === undefined) {
      owned = new Map();
      liveDirectivePatches.set(agent.id, owned);
    }
    for (const patch of patches) {
      const previous = owned.get(patch.role);
      if (previous?.clear === patch.clear && previous?.reference === patch.reference) continue;
      owned.set(patch.role, patch);
      log('info', `message directive for ${shortId(agent.id)}: ${patch.role} `
        + (patch.clear === true ? 'returns to automatic role routing' : `pinned to @${patch.reference}`));
    }
  }

  /** Human/model-facing active-pin summary for diagnostics and prompt context. */
  function directiveSummary(agent) {
    const lines = [];
    for (const role of ROLE_NAMES) {
      const directive = directiveForRole(agent, role);
      if (directive === undefined) continue;
      lines.push(directive.status === 'ok'
        ? `${role}=@${directive.reference} → ${directive.route.provider}/${directive.route.model} (pinned; no rotation or failover)`
        : `${role}=@${directive.reference} (${directive.status}; current route preserved, no manager failover)`);
    }
    return lines;
  }

  /**
   * How many sessions' live skill names are remembered, and how many names one
   * session keeps. Both are backstops: `agent/disposed` is the normal cleanup,
   * and a session only ever invokes a handful of skills.
   */
  const LIVE_SKILL_LIMIT = 1024;
  const SKILL_NAME_LIMIT = 64;

  /**
   * session id -> skill names seen in `agent/pre-step` batches this process.
   *
   * This is the signal that makes the FIRST request of a `/grilling` step route
   * as planning. The harness fires `agent/pre-step` before `agent/request` but
   * commits the step's user batch (including the skill injection) only after
   * `agent/request` returns (`dsh-agent-loop`: `preStep()` → `prepareRequest()`
   * → `session.append('user/message')`), so a log-only fold would serve the
   * first — and most important — request of the grilling turn on `main`.
   */
  const liveSkills = new Map();

  /** session id -> the last top-level trigger, so the info log fires once per switch. */
  const topTriggers = new Map();

  /**
   * session id -> `{ turn, restore, command }` for the ONE turn a one-turn
   * command owns (`/readimage` since 0.7.0, `/quicktask` since 0.7.1, `/hardtask` since 0.9.0).
   *
   * The override is keyed to the turn number that claimed the gesture, which
   * is what makes it expire by itself: every later step of that turn compares
   * equal and stays on the command's role, while the first claim of any other
   * turn compares different and ends it. `restore` remembers a hand-picked
   * composer route the command overrode (hybrid normally respects it), so the
   * pick is selected back when the commanded turn ends instead of being
   * silently dropped.
   *
   * Deliberately process-live, with no durable projection: this is per-message
   * intent, not session state. After a restart the next message routes
   * normally, which is exactly the contract — only a fresh gesture commands a
   * fresh turn.
   */
  const commandTurns = new Map();

  /** Add one skill name to a session's live list, bounded and de-duplicated. */
  function addLiveSkill(id, name) {
    const normalized = typeof name === 'string' ? name.trim().toLowerCase() : '';
    if (normalized === '' || !SKILL_NAME.test(normalized)) return;
    let names = liveSkills.get(id);
    if (names === undefined) {
      names = [];
      liveSkills.set(id, names);
      while (liveSkills.size > LIVE_SKILL_LIMIT) {
        const oldest = liveSkills.keys().next().value;
        if (oldest === undefined) break;
        liveSkills.delete(oldest);
      }
    }
    if (names.length >= SKILL_NAME_LIMIT || names.includes(normalized)) return;
    names.push(normalized);
  }

  /**
   * The planning skill currently in force for this agent, or `undefined`.
   *
   * Two sources are consulted. The live map covers the request that carries the
   * gesture itself; the `modelManagerPlanningSkill` projection is folded from
   * the durable log, so the trigger survives restart, resume and fork, and also
   * catches a model-invoked `skill` tool call on a later request. A skill stays
   * in force for the rest of the session: its instructions remain in context,
   * and the grilling interview spans many turns. Membership is read from the
   * live config on every request, so a Settings edit (or `[]`) applies to the
   * next request with no restart.
   */
  function planningSkillFor(agent) {
    const wanted = config.strategy.planningSkills;
    if (wanted.length === 0) return undefined;
    const names = [];
    const live = typeof agent?.id === 'string' ? liveSkills.get(agent.id) : undefined;
    if (Array.isArray(live)) names.push(...live);
    const state = probe(() => projections?.stateOf?.(agent?.session, PLANNING_SKILL_PROJECTION_KEY));
    if (Array.isArray(state?.skills)) names.push(...state.skills);
    for (let index = names.length - 1; index >= 0; index -= 1) {
      const name = names[index];
      if (name !== undefined && wanted.includes(name)) return name;
    }
    return undefined;
  }

  /**
   * Observe every pre-step batch and remember any skill it names.
   *
   * Registered with `{ prepend: true }` so its `await next()` returns the
   * decision *with* the harness's own skill injections (tool-skill registers as
   * an inner hook), and so the claimed direct user text — the `/grilling`
   * gesture — is visible even if that injection is unavailable. The decision is
   * returned untouched; anything this observer does must never fail a step.
   */
  async function onPreStep(payload, next) {
    const decision = await next();
    try {
      const agent = payload?.agent;
      const id = typeof agent?.id === 'string' ? agent.id : undefined;
      const isSubagent = probe(() => agent?.session?.header?.origin === 'subagent') === true;
      if (id !== undefined && decision?.kind !== 'reject') {
        for (const batch of [payload?.messages, decision?.messages]) {
          if (!Array.isArray(batch)) continue;
          for (const message of batch) {
            for (const name of skillNamesOfMessage(message)) addLiveSkill(id, name);
          }
          // The claim hook covers DSH 0.2's first request. This second scan is
          // the 0.1 fallback (and a resilience path if a claim was missed);
          // identical patches are deduplicated by observeModelDirectives.
          if (!isSubagent) observeModelDirectives(agent, batch);
        }
        // The one-turn command override binds here too, on every transport:
        // the claim boundary covers the first step, and this scan covers a
        // harness whose claim notification predates the listener (or a batch
        // the claim seam never saw). Top-level only — a child's routing stays
        // label-driven.
        if (!isSubagent) {
          for (const batch of [payload?.messages, decision?.messages]) {
            if (Array.isArray(batch)) noteCommandGesture(agent, batch, payload?.turn);
          }
          endCommandTurn(agent, payload?.turn);
        }
      }
      // On a harness that fixes the route at step preparation, keep the
      // selection correct from step to step: this call lands on the NEXT step,
      // because the current step's route was read before this hook ran. The
      // claim-boundary selection in `onInboxClaimed` is what covers the request
      // that is about to run.
      if (agent !== undefined && decision?.kind !== 'reject'
        && selectionModelOf(agent) !== undefined && config.enabled) {
        if (isSubagent) {
          const facts = catalog.get(agent.id);
          if (facts !== undefined) {
            applySelection(agent, classifySubagent(facts.label), undefined, facts.label, true);
          }
        } else {
          // A sticky mode commands every turn of the session, so it fills in
          // wherever no one-turn command owns THIS turn. A mode event queued
          // at the claim seam (appends there can be reentrant) is flushed
          // here, at the one boundary where plan mode also appends.
          const command = commandActive(agent, payload?.turn) ?? activeMode(agent)?.command;
          flushModeEvent(agent);
          const plan = planActive(ctx, agent);
          const skill = plan || command ? undefined : planningSkillFor(agent);
          const trigger = command
            ? command.mode ? `mode:${command.modeId}` : `command:${config.strategy[command.field]}`
            : skill === undefined ? (plan ? 'plan-mode' : 'main') : `skill:${skill}`;
          noteTopTrigger(agent, trigger, command);
          applySelection(agent, command ? command.role : plan || skill !== undefined ? 'planning' : 'main',
            trigger, undefined, false, command !== undefined);
        }
      }
    } catch {
      // Observe-only: a hostile message shape must never fail the step.
    }
    return decision;
  }

  /**
   * Log a top-level trigger once per switch, never once per request.
   *
   * `command` is the active command descriptor when `trigger` is a
   * `command:` or `mode:` trigger, so the log names the role its turn or
   * session runs on.
   */
  function noteTopTrigger(agent, trigger, command) {
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    if (id === undefined) return;
    if (topTriggers.get(id) === trigger) return;
    topTriggers.set(id, trigger);
    if (trigger.startsWith('skill:')) {
      log('info', `planning skill "${trigger.slice('skill:'.length)}" is active in this session; `
        + 'top-level requests route as planning');
    }
    if (trigger.startsWith('command:') && command !== undefined) {
      log('info', `/${trigger.slice('command:'.length)} commands this turn on the ${command.role} role; `
        + 'the next message without the gesture returns to the normal route');
    }
    if (trigger.startsWith('mode:') && command !== undefined) {
      log('info', `the ${trigger.slice('mode:'.length)} mode is active in this session; top-level turns run on the `
        + `${command.role} role until the mode is turned off`);
    }
  }

  /**
   * Append one durable `model-manager/mode` event, or queue it for the next
   * pre-step boundary. Pure queueing: only the LATEST pending mode is kept,
   * because intermediate switches are superseded, not replayed.
   *
   * From the command handler the append is immediate (the handler runs
   * outside any open turn); from a routing seam it may be refused as
   * reentrant, in which case the pre-step flush retries it — the same edge
   * plan mode uses for its `plan/mode` events.
   */
  function appendModeEvent(agent, mode) {
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    if (id === undefined) return;
    const appended = probe(() => {
      const append = agent?.session?.append;
      if (typeof append !== 'function') return false;
      append.call(agent.session, 'model-manager/mode', { mode });
      return true;
    });
    if (appended === true) modeEventQueue.delete(id);
    else modeEventQueue.set(id, { mode });
  }

  /** Retry a mode event a routing seam queued, at the pre-step boundary. */
  function flushModeEvent(agent) {
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    const pending = id === undefined ? undefined : modeEventQueue.get(id);
    if (pending === undefined) return;
    const appended = probe(() => {
      const append = agent?.session?.append;
      if (typeof append !== 'function') return false;
      append.call(agent.session, 'model-manager/mode', { mode: pending.mode });
      return true;
    });
    if (appended === true) modeEventQueue.delete(id);
  }

  /**
   * Latch — or switch to — the sticky mode of one top-level session.
   *
   * The entry remembers the composer pick to hand back when the mode ends;
   * the newest foreign pick wins, exactly as the one-turn override's restore
   * memory does. The durable event makes the switch visible to the composer
   * button and to a restarted engine. Latching the OTHER mode replaces the
   * entry — switching, never stacking.
   */
  function latchMode(agent, command, turn) {
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    if (id === undefined || command?.mode !== true) return false;
    const current = probe(() => selectionModelOf(agent)?.current());
    const restore = (selectionIsForeign(agent, current) ? current : undefined)
      ?? sessionModes.get(id)?.restore;
    const changed = sessionModes.get(id)?.command !== command;
    sessionModes.set(id, { command, restore, turn });
    // Idempotent by design: both routing seams scan the same claimed message,
    // and a re-typed gesture for the mode already in force appends nothing.
    // The durable event and the switch log fire only on an actual change; a
    // mode re-latched from the projection (restart) is equally unchanged.
    if (changed) {
      appendModeEvent(agent, command.modeId);
      log('info', `latched the ${command.modeId} mode for ${shortId(id)} — turns run on the ${command.role} role `
        + 'until the mode is turned off');
    }
    return true;
  }

  /**
   * Exit the sticky mode, handing the remembered composer pick back.
   *
   * The restore is a UI courtesy, not a routing veto: it is skipped when the
   * manager cannot select, when a newer hand pick already stands, or when
   * nothing was ever remembered (a mode re-latched after a restart has no
   * pre-mode pick to return to).
   */
  function dropMode(agent) {
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    if (id === undefined) return false;
    const active = sessionModes.get(id);
    if (active === undefined) return false;
    sessionModes.delete(id);
    appendModeEvent(agent, null);
    log('info', `turned the ${active.command.modeId} mode off for ${shortId(id)} — routing returns to the role routes`);
    if (active.restore === undefined) return true;
    if (!config.enabled || config.strategy.mode === 'advisory') return true;
    const model = selectionModelOf(agent);
    if (model === undefined) return true;
    try {
      // A hand pick made AFTER the mode latched is newer than the one
      // remembered then; keep it rather than eating the user's latest choice.
      const current = probe(() => model.current());
      if (selectionIsForeign(agent, current)) return true;
      model.select({
        provider: active.restore.provider,
        model: active.restore.model,
        ...(active.restore.reasoningEffort === undefined ? {} : { reasoningEffort: active.restore.reasoningEffort }),
      });
      managerSelected.delete(id);
      log('info', `restored the hand-picked ${active.restore.provider}/${active.restore.model} `
        + `for ${shortId(id)} after the ${active.command.modeId} mode`);
    } catch (error) {
      log('warn', `could not restore the hand-picked route: ${error?.message ?? error}`);
    }
    return true;
  }

  /**
   * The sticky mode in force for a top-level session, or `undefined`.
   *
   * The live map is the truth for routing. When it is silent, the durable
   * projection is consulted so a restarted process re-latches a mode the
   * session already carries (with no restore memory — the pre-mode pick is
   * lost across restart, so nothing is handed back at exit). A mode whose
   * command name is disabled (`''`) or whose role has no models stays
   * latched but INERT — routing falls through to the role routes until the
   * configuration allows it again, mirroring the one-turn never-bind rule.
   */
  function activeMode(agent) {
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    if (id === undefined) return undefined;
    const usable = (command) => config.strategy[command.field] !== ''
      && effectiveModels(command.role).length > 0;
    const live = sessionModes.get(id);
    if (live !== undefined) return usable(live.command) ? live : undefined;
    const state = probe(() => projections?.stateOf?.(agent?.session, MODE_PROJECTION_KEY));
    const mode = state?.mode;
    if (mode !== 'quick' && mode !== 'hard') return undefined;
    const command = TURN_COMMANDS.find((descriptor) => descriptor.modeId === mode);
    if (command === undefined || !usable(command)) return undefined;
    sessionModes.set(id, { command, restore: undefined, turn: undefined });
    log('info', `re-latched the ${command.modeId} mode for ${shortId(id)} from the session log`);
    return sessionModes.get(id);
  }

  /**
   * The one-turn command owning the turn a step belongs to, or `undefined`.
   * A bound turn only answers for its own turn number: a mid-turn steering
   * message (no gesture, same turn) keeps the command; a later turn does not.
   */
  function commandActive(agent, turn) {
    if (!Number.isSafeInteger(turn)) return undefined;
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    const active = id === undefined ? undefined : commandTurns.get(id);
    return active !== undefined && active.turn === turn ? active.command : undefined;
  }

  /**
   * The first TURN_COMMANDS descriptor whose configured name appears as a
   * gesture in a batch of user messages, or `undefined`.
   *
   * `TURN_COMMANDS` order decides a message carrying two command tokens:
   * `/readimage` beats everything, because the image in the message can
   * only be served by a vision-capable model; `/hardtask` then beats
   * `/quicktask`, because hard work fails outright on the cheap tier while
   * a quick turn on planning only costs more; and a quick turn itself is a
   * cost preference the user can re-issue.
   *
   * A command whose role resolves to no models never binds: there is no
   * route to command, and binding anyway would let the report claim a turn
   * "ran on" a role nothing was selected for. The handler and the cheat
   * sheet gate on the same emptiness, so every surface then agrees: the
   * gesture is inert, not half-alive.
   */
  function turnCommandInMessages(messages) {
    for (const command of TURN_COMMANDS) {
      const name = config.strategy[command.field];
      if (name !== '' && effectiveModels(command.role).length > 0
        && commandGestureInMessages(messages, name)) return command;
    }
    return undefined;
  }

  /**
   * Note every command gesture in a batch of user messages (0.10.0).
   *
   * The quick/hard commands are MODE switches: the first mode gesture in
   * `TURN_COMMANDS` order latches — or, carrying the bare `off` argument on
   * the same line, exits — the sticky mode, instead of binding a turn. The
   * mode then commands this turn and every later one, so the gesture itself
   * has nothing left to bind. A message carrying a mode token AND `/readimage`
   * still binds the readimage turn: the image command owns its turn, the mode
   * latches behind it.
   *
   * Called at both routing seams (the claim boundary and the pre-step batch)
   * with the turn number the harness reports, so any binding is to the turn
   * that OWNS the message — a mid-turn steering message without the gesture
   * cannot steal or cancel it. A consecutive commanded turn keeps the original
   * `restore` route: the pick to hand back is the one from before the first
   * override, never the role route the manager itself selected. The mode's own
   * restore memory is refreshed the same way: a composer pick newer than the
   * latch replaces what the mode must hand back when it ends.
   */
  function noteCommandGesture(agent, messages, turn) {
    if (!Number.isSafeInteger(turn)) return;
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    if (id === undefined) return;
    const current = probe(() => selectionModelOf(agent)?.current());
    // A pick made after the previous commanded turn — or after the mode
    // latched — is newer than the one remembered then, so it replaces the
    // memory: what must come back is the user's LATEST choice, never a stale
    // one. When current is the manager's own route (the ordinary case) it is
    // not foreign and the remembered pick stands.
    const refresh = (entry) => {
      if (entry !== undefined && selectionIsForeign(agent, current)) entry.restore = current;
    };
    refresh(sessionModes.get(id));
    for (const command of TURN_COMMANDS) {
      if (command.mode !== true) continue;
      const name = config.strategy[command.field];
      if (name === '' || !commandGestureInMessages(messages, name)) continue;
      if (commandArgumentAfter(messages, name) === 'off') {
        dropMode(agent);
      } else if (effectiveModels(command.role).length > 0) {
        latchMode(agent, command, turn);
      } else {
        // The never-bind rule, mode edition: nothing to switch to, so the
        // gesture is inert — the handler and the cheat sheet refuse on the
        // same emptiness and every surface agrees.
        log('warn', `/${name}: no ${command.role} model is configured — ${command.configureHint} `
          + `— so the ${command.modeId} mode is not entered`);
      }
      break;
    }
    const command = turnCommandInMessages(messages);
    if (command === undefined || command.mode === true) return;
    const existing = commandTurns.get(id);
    if (existing?.turn === turn) return;
    const restore = (selectionIsForeign(agent, current) ? current : undefined) ?? existing?.restore;
    commandTurns.set(id, { turn, restore, command });
  }

  /**
   * End the one-turn override when a DIFFERENT turn claims input, handing a
   * remembered composer pick back.
   *
   * While a sticky mode is in force the very next turn is commanded again,
   * so restoring the pre-command pick here would only churn the selection
   * between two adjacent turns: the pick is handed back when the MODE ends
   * instead, and only the turn binding is dropped now.
   *
   * The restore is selected before the normal role decision runs. It is a UI
   * courtesy, not a routing veto: a composer pick no longer locks the route,
   * so the next plain turn applies the active role's route again (a message
   * pin, if any, still wins). Ownership is dropped on purpose so the restored
   * pick is never mistaken for a manager-applied route. On the 0.1.x rewrite
   * path nothing was ever durably selected, so there is nothing to restore.
   */
  function endCommandTurn(agent, turn) {
    const id = typeof agent?.id === 'string' ? agent.id : undefined;
    if (id === undefined || !Number.isSafeInteger(turn)) return;
    const active = commandTurns.get(id);
    if (active === undefined || active.turn === turn) return;
    commandTurns.delete(id);
    // While a sticky mode is in force the very next turn is commanded again,
    // so restoring the pre-command pick here would only churn the selection
    // between two adjacent turns: the pick is handed back when the MODE ends
    // instead. The pick the ending override remembered must SURVIVE into the
    // mode's own memory first — a mode latched on the message after a
    // `/readimage` turn adopts that turn's restore, or the hand-back at mode
    // exit would silently lose it.
    const mode = sessionModes.get(id);
    if (mode !== undefined) {
      if (mode.restore === undefined && active.restore !== undefined) {
        mode.restore = active.restore;
      }
      return;
    }
    if (active.restore === undefined) return;
    if (!config.enabled || config.strategy.mode === 'advisory') return;
    const model = selectionModelOf(agent);
    if (model === undefined) return;
    try {
      // A hand pick made AFTER the commanded turn is newer than the one
      // remembered at command time. Keep it and drop ownership — restoring
      // the stale memory would eat the user's latest choice, which is exactly
      // what the hand-back exists to protect.
      const current = probe(() => model.current());
      if (selectionIsForeign(agent, current)) {
        managerSelected.delete(id);
        return;
      }
      model.select({
        provider: active.restore.provider,
        model: active.restore.model,
        ...(active.restore.reasoningEffort === undefined ? {} : { reasoningEffort: active.restore.reasoningEffort }),
      });
      managerSelected.delete(id);
      log('info', `restored the hand-picked ${active.restore.provider}/${active.restore.model} `
        + `for ${shortId(id)} after the ${active.command.feature} turn`);
    } catch (error) {
      log('warn', `could not restore the hand-picked route: ${error?.message ?? error}`);
    }
  }

  /**
   * First-wins name ownership across the one-turn commands, in `TURN_COMMANDS`
   * order: the name each command's live config value resolves to, mapped to
   * the command that owns it. Used by the registration (the registry itself
   * only shadows a duplicate name) and by the `routes` note, so the two can
   * never disagree about who owns a token.
   */
  function turnCommandOwners() {
    const owner = new Map();
    for (const command of TURN_COMMANDS) {
      const name = config.strategy[command.field];
      if (name !== '' && !owner.has(name)) owner.set(name, command);
    }
    return owner;
  }

  /**
   * Whether a one-turn command is registered under its live config name —
   * the fact `routes` reports next to each command, so an operator can tell
   * "configured" from "actually invocable in this composition".
   */
  function commandRegistered(command) {
    return commandRegistrations.get(command.key)?.name === config.strategy[command.field];
  }

  /** The model list a role actually resolves to, including the vision fallback. */
  function effectiveModels(key) {
    const role = roleOf(key);
    if (role && role.models.length > 0) return role.models;
    if (key === 'vision') return roleOf('execution')?.models ?? [];
    return [];
  }

  /**
   * Choose a route for a role without committing a round-robin advance.
   *
   * The counter is committed only when the route is actually applied, so an
   * advisory pass or a respected explicit choice does not consume a turn of the
   * rotation. One strategy (`config.pick`) governs every role; the rotation
   * counter itself stays per-role so each list rotates independently.
   *
   * `sessionId` selects the failover position for `pick: 'first'`, where the
   * ordered list is a failover chain rather than a rotation. The cursor is
   * keyed per (session, role): a session that failed over while it was serving
   * `planning` (say, in plan mode) must not come back to `main` already pushed
   * off `main`'s first model — each tier's chain wears down independently.
   */
  function routeCandidate(key, sessionId) {
    const models = effectiveModels(key);
    if (models.length === 0) return undefined;
    if (models.length === 1) return { route: models[0], commit() {} };
    const owner = roleOf(key)?.models.length > 0 ? key : 'execution';
    if (config.pick === 'round-robin') {
      const index = roundRobin.get(owner) ?? 0;
      return {
        route: models[index],
        commit() {
          roundRobin.set(owner, (index + 1) % models.length);
        },
      };
    }
    const at = Math.min(failover.get(failoverKey(sessionId, key)) ?? 0, models.length - 1);
    return { route: models[at], commit() {} };
  }

  /**
   * Resolve a role for one agent. A valid message pin bypasses every automatic
   * cursor; an unresolved pin fails closed and preserves the current route.
   * In neither case is round-robin or failover state consumed.
   */
  function candidateForAgent(agent, role) {
    const directive = directiveForRole(agent, role);
    if (directive === undefined) return routeCandidate(role, agent?.id);
    noteDirectiveProblem(agent, role, directive);
    if (directive.status !== 'ok') return { route: undefined, directive, commit() {} };
    return { route: directive.route, directive, commit() {} };
  }

  // -- model selection (DSH 0.2.x) ------------------------------------------

  /**
   * Whether the agent's current selection was recorded by somebody else.
   *
   * A route the manager selected is its own; a route equal to the agent's
   * creation options is the deployment default (or the inherited parent route).
   * Anything else is a foreign origin — a composer pick, resume override, or
   * explicit child route. This is report/lineage metadata, not a top-level veto.
   */
  function selectionIsForeign(agent, current) {
    if (current === undefined) return false;
    if (managerSelected.get(agent.id) === routeKey(current)) return false;
    const options = probe(() => agent?.options);
    if (options !== undefined && options.provider === current.provider && options.model === current.model) return false;
    return true;
  }

  /**
   * The hybrid gate for a subagent's current route.
   *
   * Mirrors the request-path rule the 0.1.x engine implements: a child is
   * routed when the route is manager-owned or provably inherited from the
   * delegating parent, and respected when it names a route nobody can prove was
   * inherited (an explicit child choice, or unresolvable lineage).
   */
  function childRouteIsInherited(agent, current) {
    if (current === undefined) return true;
    if (managerSelected.get(agent.id) === routeKey(current)) return true;
    const previous = usage.get(agent.id);
    if (previous?.applied === true
      && previous.provider === current.provider
      && previous.model === current.model) return true;
    const parent = findParent(ctx, agent.id);
    const parentRoute = parent === undefined ? undefined : effectiveRouteOf(parent);
    if (parentRoute === undefined) return false;
    return parentRoute.provider === current.provider && parentRoute.model === current.model;
  }

  /** Whether `hybrid` permits replacing the agent's current route with `route`. */
  function selectionAllowed(agent, current, isSubagent) {
    if (config.strategy.mode !== 'hybrid') return true;
    // A composer pick is no longer a routing lock. Only a direct @model message
    // pins a top-level role; otherwise its configured role route always applies.
    if (!isSubagent) return true;
    return childRouteIsInherited(agent, current);
  }

  /**
   * Assign a role's route through `agent.model.select()`.
   *
   * This is the only legal way to change a model on DSH 0.2.x: the loop fixes
   * provider/model/reasoningEffort at step preparation and rejects an
   * `agent/request` that proposes another route. Selection applies to the next
   * step whose preparation has not begun, so callers run it at `turn/start`
   * (before the first step) and at `agent/pre-step` (for the step after the one
   * in flight). Returns whether a selection was recorded; every failure is
   * contained.
   *
   * `force` is the one-turn commands' authority (`/readimage`, `/quicktask`, `/hardtask`):
   * an explicit user instruction for THIS message outranks the child
   * inheritance safeguard for the turn it commands. A composer pick is no
   * longer a routing lock, but `endCommandTurn` still hands the pick back to
   * the UI afterwards. `force` never bypasses the master switch or advisory
   * mode — those mean the manager does not move routes at all.
   */
  function applySelection(agent, role, trigger, label, isSubagent, force = false) {
    const model = selectionModelOf(agent);
    if (model === undefined || !config.enabled) return false;
    try {
      if (config.strategy.mode === 'advisory') return false;
      const candidate = candidateForAgent(agent, role);
      if (candidate?.route === undefined) return false;
      const route = candidate.route;
      const current = probe(() => model.current());
      // Message pins are user-authoritative even for an explicitly delegated
      // child route, and a one-turn command forces its role for this turn.
      // Unpinned, unforced children keep the existing inheritance safeguard.
      if (!force && candidate.directive === undefined && !selectionAllowed(agent, current, isSubagent)) {
        return false;
      }
      if (sameSelection(current, route)) {
        managerSelected.set(agent.id, routeKey(route));
        return false;
      }
      model.select({
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      });
      candidate.commit();
      managerSelected.delete(agent.id);
      managerSelected.set(agent.id, routeKey(route));
      while (managerSelected.size > MANAGER_APPLIED_LIMIT) {
        const oldest = managerSelected.keys().next().value;
        if (oldest === undefined) break;
        managerSelected.delete(oldest);
      }
      log('info', `selected ${route.provider}/${route.model} for ${shortId(agent.id)} (${role}) `
        + `before step preparation${trigger === undefined ? '' : ` — ${trigger}`}`);
      return true;
    } catch (error) {
      log('warn', `model selection skipped: ${error?.message ?? error}`);
      return false;
    }
  }

  /**
   * One line describing how this harness accepts a route change.
   *
   * The two supported contracts differ enough that an operator has to be able
   * to tell which one is in force: 0.1.x rewrites the `agent/request` proposal,
   * 0.2.x fixes the route at step preparation and only accepts
   * `agent.model.select()` before it. Capability is read from the live agents,
   * so this reports what the running composition actually does.
   */
  function selectionTransport() {
    const agents = probe(() => ctx.get('agents'));
    const list = typeof agents?.list === 'function' ? probe(() => agents.list()) : undefined;
    const live = Array.isArray(list) ? list : [];
    if (live.length === 0) return 'not decided yet (no live agent has been observed)';
    if (live.some((agent) => selectionModelOf(agent) !== undefined)) {
      return 'agent.model.select() before step preparation (DSH ≥ 0.2)';
    }
    return 'agent/request route rewrite (DSH 0.1.x)';
  }

  /** The live agent a session belongs to, or `undefined`. */
  function agentForSession(session) {
    const agents = probe(() => ctx.get('agents'));
    if (agents === undefined || session === undefined) return undefined;
    const direct = typeof agents.get === 'function' ? probe(() => agents.get(session.id)) : undefined;
    if (direct !== undefined) return direct;
    if (typeof agents.list !== 'function') return undefined;
    return probe(() => agents.list().find((candidate) => candidate.session === session));
  }

  /**
   * Decide the role for a step that is claiming its input.
   *
   * `agent/inbox/claimed` is the one moment that beats the route fix without
   * fighting it: the loop's `preStep()` claims the batch first and reads
   * `agent.model.current()` straight after, and the claim notifications are
   * emitted outside any session append — so a selection made here is accepted
   * and lands on the step that is about to run. (`session/event` cannot do
   * this: its listeners run inside the append that is being published, where a
   * nested append is refused as reentrant.)
   *
   * The claimed message is what names the intent — the `/grilling` gesture, or
   * the plain prompt that leaves the session on `main` — so this is also where
   * a turn's FIRST request gets its role. Everything is wrapped: a selection
   * hook must never fail a step.
   */
  function onInboxClaimed(payload) {
    try {
      if (!config.enabled) return;
      const agent = payload?.agent;
      const message = payload?.message;
      if (agent === undefined) return;
      const isSubagent = probe(() => agent.session?.header?.origin === 'subagent') === true;
      // Only top-level human input is authoritative. Subagents inherit these
      // pins through directiveStateFor rather than promoting their own briefs.
      if (!isSubagent) observeModelDirectives(agent, [message]);
      if (selectionModelOf(agent) === undefined) return;
      if (isSubagent) {
        const facts = catalog.get(agent.id);
        // The label only exists behind an async listing. A child whose facts are
        // not cached yet runs its first step on the inherited route; the
        // pre-step hook then corrects it from the second step on. The eager
        // lookup in `subagent/start` usually wins that race.
        if (facts !== undefined) {
          applySelection(agent, classifySubagent(facts.label), undefined, facts.label, true);
        }
        return;
      }
      // The claimed message names the intent, and the payload names the turn
      // that owns it: bind the one-turn command override to THAT turn, end any
      // older one (handing a remembered composer pick back), then decide the
      // role. A command outranks plan mode and planning skills for its own
      // turn — it is the most recent explicit instruction — and only for that
      // turn.
      const turn = payload?.turn;
      noteCommandGesture(agent, [message], turn);
      endCommandTurn(agent, turn);
      const command = commandActive(agent, turn) ?? activeMode(agent)?.command;
      const plan = planActive(ctx, agent);
      const skill = plan || command
        ? undefined
        : (planningSkillFor(agent)
          ?? planningSkillInMessages([message], config.strategy.planningSkills));
      const trigger = command
        ? command.mode ? `mode:${command.modeId}` : `command:${config.strategy[command.field]}`
        : skill === undefined ? (plan ? 'plan-mode' : 'main') : `skill:${skill}`;
      noteTopTrigger(agent, trigger, command);
      applySelection(agent, command ? command.role : plan || skill !== undefined ? 'planning' : 'main',
        trigger, undefined, false, command !== undefined);
    } catch {
      /* observe-only at the claim boundary */
    }
  }

  /**
   * Which role owns a delegated child, from its delegation label.
   *
   * A leading `plan:` / `vision:` prefix is authoritative — it is the one signal
   * the delegating model writes *on purpose*, so it must beat the keyword scan.
   * That is what the policy text teaches, so honouring it makes the documented
   * rule true: "plan: analyse the screenshots" is planning work even though a
   * bare keyword label fitting both tiers goes to vision.
   */
  function classifySubagent(label) {
    const text = String(label ?? '').trim();
    if (text === '') return 'execution';
    const lower = text.toLowerCase();
    if (lower.startsWith('plan:')) return 'planning';
    if (lower.startsWith('vision:')) return 'vision';
    if (visionMatch(text)) return 'vision';
    if (planningMatch(text)) return 'planning';
    return 'execution';
  }

  /**
   * The delegation policy for one prompt assembly, or `''` when none applies.
   *
   * Rendered only for the *orchestrating* top-level agent: a delegated child
   * already carries the harness's fixed `subagent:delegation` runtime context,
   * and encouraging a child to delegate further would push every unit one more
   * depth level down for no benefit. Depth is read from the session header the
   * same way `delegationDepthOf` does (`header.delegationDepth ?? 0`).
   *
   * Tool availability is verified against the assembly's own scope, so an agent
   * whose composition restricted the delegation tools never sees a policy
   * naming a tool it cannot call. Tier availability is passed through too, so
   * the text never advertises a `plan:` or `vision:` tier that has no models
   * behind it, and never warns about `provider`/`model` overrides in `advisory`
   * mode where nothing is routed at all.
   */
  function delegationPolicy(context) {
    try {
      if (!config.enabled) return '';
      const level = config.strategy.autoDelegate;
      if (level === 'off') return '';
      const agent = context?.agent;
      if (agent !== undefined) {
        const header = agent.session?.header;
        if (header?.origin === 'subagent') return '';
        const depth = header?.delegationDepth;
        if (typeof depth === 'number' && depth > 0) return '';
      }
      if (toolsService === undefined || typeof toolsService.get !== 'function') return '';
      const scope = context?.scope;
      const available = DELEGATION_TOOL_NAMES
        .filter((name) => probe(() => toolsService.get(name, scope)) !== undefined);
      return delegationPolicyText(level, available, {
        planning: effectiveModels('planning').length > 0,
        vision: effectiveModels('vision').length > 0,
        routed: config.strategy.mode !== 'advisory',
      });
    } catch {
      // A prompt section must never throw: an empty policy degrades to the
      // harness's own behaviour, which is exactly the pre-0.3.0 state.
      return '';
    }
  }

  function remember(sessionId, entry) {
    const previous = usage.get(sessionId);
    // Re-insert so the map stays in least-recently-used order for eviction.
    if (previous !== undefined) usage.delete(sessionId);
    usage.set(sessionId, {
      ...(previous ?? {}),
      ...entry,
      requests: (previous?.requests ?? 0) + 1,
      at: Date.now(),
    });
    while (usage.size > config.strategy.historyLimit) {
      const oldest = usage.keys().next().value;
      if (oldest === undefined) break;
      usage.delete(oldest);
    }
  }

  /**
   * Read one parent's direct-child catalog rows, or `undefined` when the
   * catalog is unavailable on this host.
   *
   * DSH 0.2.1-rc.2 removed `ctx.subagents.listChildren` (subagent-service-methods
   * guide); the replacement is the durable `subagentCatalog` projection read
   * through a live-preferred Session observation — exactly what dsh-subagent's
   * own `listChildren` does internally. The observation is released in a
   * `finally` so no read leaks a lease. Hosts that still expose the removed
   * service method (0.1.x–0.2.1-rc.1) keep working through it.
   */
  async function readChildCatalog(parentId) {
    if (typeof parentId !== 'string' || parentId === '') return undefined;
    const query = probe(() => ctx.get('sessionQuery'));
    if (query !== undefined && typeof query.observeSession === 'function') {
      let observation;
      try {
        observation = await query.observeSession(parentId, {});
      } catch {
        observation = undefined;
      }
      try {
        const entries = observation?.projections?.values?.subagentCatalog;
        // A present value is authoritative; a missing one means the host never
        // registered the subagentCatalog fold, so the legacy service below is
        // the remaining candidate rather than an empty result.
        if (Array.isArray(entries)) return entries;
      } finally {
        const dispose = observation?.[Symbol.dispose];
        if (typeof dispose === 'function') {
          try { dispose.call(observation); } catch { /* best effort */ }
        }
      }
    }
    const subagents = probe(() => ctx.get('subagents'));
    if (!subagents || typeof subagents.listChildren !== 'function') return undefined;
    try {
      const children = await subagents.listChildren(parentId);
      if (Array.isArray(children)) return children;
    } catch {
      // Unavailable on this host; the caller degrades to "no catalog".
    }
    return undefined;
  }

  /** Cache one parent's direct children. */
  async function cacheChildrenOf(parentId) {
    const children = await readChildCatalog(parentId);
    if (children === undefined) return false;
    for (const child of children) {
      if (!child || child.id === undefined) continue;
      catalog.set(child.id, {
        label: typeof child.label === 'string' ? child.label : undefined,
        parentId,
        mode: child.mode,
        createdAt: child.createdAt,
      });
    }
    return true;
  }

  /** Refresh the child catalog for every live agent (used by reporting). */
  async function refreshCatalog() {
    const agents = probe(() => ctx.get('agents'));
    if (!agents || typeof agents.list !== 'function') return false;
    let found = false;
    for (const agent of agents.list()) {
      if (await cacheChildrenOf(agent.id)) found = true;
    }
    return found;
  }

  /**
   * Resolve one child's catalog facts on demand.
   *
   * Deliberately not latched behind a one-shot "catalog loaded" flag: a child
   * created after the first lookup must still be resolvable on its first
   * request, otherwise the very delegations the manager exists to route would
   * fall through to the default role.
   */
  function lookupChild(childId) {
    const known = catalog.get(childId);
    if (known !== undefined) return Promise.resolve(known);
    const inFlight = childLookups.get(childId);
    if (inFlight !== undefined) return inFlight;
    const pending = (async () => {
      const parent = findParent(ctx, childId);
      if (parent !== undefined) await cacheChildrenOf(parent.id);
      // Fall back to a full sweep when lineage could not be resolved.
      if (!catalog.has(childId)) await refreshCatalog();
      return catalog.get(childId);
    })().catch(() => undefined).finally(() => {
      childLookups.delete(childId);
    });
    childLookups.set(childId, pending);
    return pending;
  }

  async function factsFor(childId) {
    return catalog.get(childId) ?? (await lookupChild(childId));
  }

  // -- request routing ------------------------------------------------------

  async function onAgentRequest(payload, next) {
    const resolved = await next();
    try {
      const agent = payload?.agent;
      if (agent === undefined) return resolved;
      const isSubagent = probe(() => agent.session?.header?.origin === 'subagent') === true;

      let role;
      let label;
      let trigger;
      let command;
      if (isSubagent) {
        const facts = await factsFor(agent.id);
        label = facts?.label;
        role = classifySubagent(label);
      } else {
        // The one-turn commands own their turn outright; below them, plan mode
        // is the harness's own "thinking work" mode and a planning skill
        // (`grilling` / `grill-me`) is the user's own version of the same
        // intent, so both put the top-level session on the planning tier.
        command = commandActive(agent, payload?.turn) ?? activeMode(agent)?.command;
        const plan = planActive(ctx, agent);
        const skill = plan || command ? undefined : planningSkillFor(agent);
        trigger = command
          ? command.mode ? `mode:${command.modeId}` : `command:${config.strategy[command.field]}`
          : skill === undefined ? (plan ? 'plan-mode' : 'main') : `skill:${skill}`;
        // Only claim routing when routing is on; a disabled manager still records
        // the trigger in its observed rows, but must not log that requests route.
        if (config.enabled) noteTopTrigger(agent, trigger, command);
        role = command ? command.role : plan || skill !== undefined ? 'planning' : 'main';
      }

      // Master switch off: observe and record, but never rewrite a route. The
      // record is what makes `model_manager report` useful even with routing
      // disabled — "which model did this subagent use" is a question the user
      // still wants answered.
      if (!config.enabled) {
        remember(agent.id, {
          role,
          trigger,
          label,
          isSubagent,
          provider: resolved.provider,
          model: resolved.model,
          reasoningEffort: resolved.reasoningEffort,
          reason: 'manager disabled (observed only)',
          applied: false,
          parentId: catalog.get(agent.id)?.parentId,
        });
        return resolved;
      }

      // DSH 0.2.x fixes provider/model/reasoningEffort at step preparation and
      // aborts the turn when this waterfall proposes another route. Routing
      // therefore happens through `agent.model.select()` at `turn/start` and
      // `agent/pre-step`; here the manager only records what the step fixed and
      // returns it untouched.
      if (selectionModelOf(agent) !== undefined) {
        const candidate = candidateForAgent(agent, role);
        const invalidDirective = candidate?.directive !== undefined && candidate.route === undefined;
        const matches = !invalidDirective && (managerSelected.get(agent.id) === routeKey(resolved)
          || (candidate?.route !== undefined
            && candidate.route.provider === resolved.provider
            && candidate.route.model === resolved.model));
        remember(agent.id, {
          role,
          trigger,
          label,
          isSubagent,
          provider: resolved.provider,
          model: resolved.model,
          reasoningEffort: resolved.reasoningEffort,
          reason: invalidDirective
            ? 'message directive unresolved'
            : candidate?.directive !== undefined && matches
              ? 'message directive (pinned)'
              : matches
                ? 'step route selected before preparation'
                : 'step route fixed by the session',
          applied: matches,
          pinned: candidate?.directive !== undefined,
          pinRoute: candidate?.directive?.status === 'ok' && matches
            ? { provider: resolved.provider, model: resolved.model } : undefined,
          parentId: catalog.get(agent.id)?.parentId,
        });
        return resolved;
      }

      // Record the attempt group, so the failover budget is per (turn, step).
      // `agent/request` re-fires for every attempt of the same step, so this
      // resets only when the step actually changes.
      const stepKey = `${payload?.turn}:${payload?.step}`;
      const tracked = stepSwitches.get(agent.id);
      if (tracked === undefined || tracked.key !== stepKey) {
        stepSwitches.set(agent.id, { key: stepKey, switches: 0 });
      }

      const candidate = candidateForAgent(agent, role);
      if (candidate?.route === undefined) {
        remember(agent.id, {
          role,
          trigger,
          provider: resolved.provider,
          model: resolved.model,
          reason: candidate?.directive !== undefined
            ? 'message directive unresolved' : 'passthrough (role unconfigured)',
          applied: false,
          pinned: candidate?.directive !== undefined,
          isSubagent,
          label,
        });
        return resolved;
      }
      const route = candidate.route;

      const mode = config.strategy.mode;
      let reason = 'applied';
      let didApply = false;
      let output;

      if (mode === 'advisory') {
        reason = 'advisory (not applied)';
        output = resolved;
      } else if (candidate.directive !== undefined) {
        // A direct user pin outranks composer and delegation choices. Its
        // candidate has a no-op commit, so rotation/failover cursors stay put.
        reason = 'message directive (pinned)';
        output = applyRoute(resolved, route);
        didApply = true;
      } else {
        let inherited = true;
        // Composer selections deliberately have no branch here: under hybrid
        // the top-level role route applies whether or not a person picked a
        // model in the main UI. Only a message directive creates a lasting pin.
        // The one-turn commands still force their role for the commanded turn
        // (see `command` above); the turn after it routes by role again.
        if (mode === 'hybrid' && isSubagent) {
          // Respect an explicit delegation choice. A child counts as inheriting
          // when its resolved route is either the delegating parent's *effective*
          // route (mirroring DSH's own parentAgentOptionsForDelegation) or the
          // route this manager itself assigned earlier — the latter keeps a
          // long-running child manager-owned instead of letting the first route
          // it applied masquerade as a choice the caller made.
          const previous = usage.get(agent.id);
          const managerOwned = managerApplied.get(agent.id) === routeKey({ provider: resolved.provider, model: resolved.model })
            || (previous?.applied === true
              && previous.provider === resolved.provider
              && previous.model === resolved.model);
          if (managerOwned) {
            reason = 'applied (manager-owned)';
          } else {
            const parent = findParent(ctx, agent.id);
            const parentRoute = parent === undefined ? undefined : effectiveRouteOf(parent);
            if (parentRoute === undefined) {
              // Lineage unresolvable (parent disposed, resumed descendant). Do
              // not overwrite a route the manager cannot prove it inherited.
              inherited = false;
              reason = 'lineage unresolved (child route respected)';
            } else if (parentRoute.provider !== resolved.provider || parentRoute.model !== resolved.model) {
              inherited = false;
              reason = 'explicit child route (respected)';
            }
          }
        }
        output = inherited ? applyRoute(resolved, route) : resolved;
        didApply = inherited;
        if (didApply && command) {
          // A mode commands the session until turned off; a one-turn command
          // owns only its turn. The reason line must not claim "one turn" for
          // a turn a sticky mode served.
          reason = command.mode
            ? `applied (${command.feature} mode)`
            : `applied (${command.feature} command, one turn)`;
        }
      }

      // Commit the rotation only when a route was actually applied, and record
      // ownership in a map the usage LRU cap cannot evict.
      if (didApply) {
        candidate.commit();
        managerApplied.delete(agent.id);
        managerApplied.set(agent.id, routeKey({ provider: output.provider, model: output.model }));
        while (managerApplied.size > MANAGER_APPLIED_LIMIT) {
          const oldest = managerApplied.keys().next().value;
          if (oldest === undefined) break;
          managerApplied.delete(oldest);
        }
      }

      remember(agent.id, {
        role,
        trigger,
        label,
        isSubagent,
        provider: output.provider,
        model: output.model,
        reasoningEffort: output.reasoningEffort,
        reason,
        applied: didApply,
        pinned: candidate.directive !== undefined,
        pinRoute: candidate.directive?.status === 'ok' && didApply
          ? { provider: output.provider, model: output.model } : undefined,
        parentId: catalog.get(agent.id)?.parentId,
      });
      return output;
    } catch (error) {
      log('warn', `routing skipped for one request: ${error?.message ?? error}`);
      return resolved;
    }
  }

  /**
   * Remember that a DSH 0.2.x failover needs an automatic continuation.
   *
   * `agent.followup()` only wakes a driver from its idle phase, while
   * `agent/request-error` runs inside the still-running failed turn — so the
   * continuation is armed here and actually sent from `onAgentStatus` when
   * that turn ends. The budget is spent here; a success or a fresh human
   * prompt resets it through the session/event listener.
   */
  function noteFailoverContinuation(agent, facts) {
    const id = agent?.id;
    if (typeof id !== 'string') return;
    const spent = autoContinueSpent.get(id) ?? 0;
    if (spent >= MAX_AUTO_CONTINUES) {
      log('warn', `failover: automatic continuation limit reached for ${shortId(id)} `
        + `(${spent}/${MAX_AUTO_CONTINUES} this episode); the next request needs the user to continue it`);
      return;
    }
    autoContinueSpent.set(id, spent + 1);
    failoverContinuations.set(id, { ...facts, attempt: spent + 1 });
  }

  /** One identified user-role notice that asks the model to resume the interrupted task. */
  function failoverContinuationMessage(facts) {
    const from = `${facts.from.provider}/${facts.from.model}`;
    const to = `${facts.to.provider}/${facts.to.model}`;
    const code = typeof facts.failure?.code === 'string' && facts.failure.code !== ''
      ? facts.failure.code : 'ERROR';
    const raw = typeof facts.failure?.message === 'string' ? facts.failure.message : '';
    const detail = raw.trim() === ''
      ? ''
      : `: ${raw.length > 160 ? `${raw.slice(0, 159)}…` : raw}`;
    const summary = `failover ${from} → ${to} (${code})`;
    return Object.freeze({
      role: 'user',
      id: randomUUID(),
      source: Object.freeze({
        kind: 'model-manager-failover',
        form: 'notice',
        summary: summary.length > 120 ? `${summary.slice(0, 119)}…` : summary,
      }),
      content: Object.freeze([Object.freeze({
        type: 'text',
        text: `[model-manager] The request to ${from} failed (${code}${detail}). `
          + `The manager switched to ${to}. This is an automatic continuation after a model failover: `
          + 'continue the interrupted task from where it left off. Do not ask the user to repeat their request, '
          + 'and do not reply merely to acknowledge this notice.',
      })]),
    });
  }

  /**
   * Send the armed continuation once the failed turn's agent reaches idle.
   *
   * Re-reads the live selection and master switch before sending: a manual
   * model change after the failure is the user's newer intent and wins, and a
   * manager switched off meanwhile must not keep acting. The send is deferred
   * one microtask so the driver's idle phase is fully settled.
   */
  function onAgentStatus(payload) {
    try {
      if (payload?.status !== 'idle') return;
      const agent = payload?.agent;
      const id = typeof agent?.id === 'string' ? agent.id : undefined;
      if (id === undefined) return;
      const pending = failoverContinuations.get(id);
      if (pending === undefined) return;
      failoverContinuations.delete(id);
      if (!config.enabled || config.strategy.mode === 'advisory') return;
      if (pending.signal?.aborted === true) return;
      if (typeof agent.followup !== 'function') return;
      queueMicrotask(() => {
        try {
          if (failoverContinuations.has(id)) return;
          if (agent.status !== undefined && agent.status !== 'idle') return;
          if (!config.enabled || config.strategy.mode === 'advisory') return;
          const model = selectionModelOf(agent);
          const selected = model === undefined ? undefined : probe(() => model.current());
          if (selected === undefined
            || selected.provider !== pending.to.provider
            || selected.model !== pending.to.model) {
            log('info', `failover continuation skipped for ${shortId(id)}: the selected route changed`);
            return;
          }
          agent.followup(failoverContinuationMessage(pending));
          log('warn', `failover: automatically continuing ${pending.role} on `
            + `${pending.to.provider}/${pending.to.model} after ${pending.from.provider}/${pending.from.model} `
            + `failed (${pending.failure?.code ?? 'ERROR'}); automatic continuation `
            + `${pending.attempt}/${MAX_AUTO_CONTINUES}`);
        } catch (error) {
          log('warn', `failover continuation could not be sent: ${error?.message ?? error}`);
        }
      });
    } catch (error) {
      log('warn', `failover continuation skipped: ${error?.message ?? error}`);
    }
  }

  /** A successful request (or a fresh human prompt) ends the failover episode. */
  function onSessionEvent(session, event) {
    try {
      const id = session?.id;
      if (typeof id !== 'string') return;
      if (event?.type === 'assistant/message') {
        autoContinueSpent.delete(id);
        failoverContinuations.delete(id);
      } else if (event?.type === 'user/message' && event?.data?.source?.kind === 'user') {
        autoContinueSpent.delete(id);
      }
    } catch {
      /* observe-only */
    }
  }

  /**
   * In-step model failover.
   *
   * `agent/request-error` is the harness's recovery seam: it fires once per
   * genuinely failed model-request attempt. Downstream is asked first, so
   * `dsh-llm-retry` (same-model backoff), `dsh-compaction-basic` (context
   * overflow) and `dsh-compaction-image-offload` (image offload) stay
   * authoritative. Only when they all decline does this advance the role's
   * failover pointer and ask the loop to re-run the SAME step; re-running
   * re-enters `agent/request`, which then picks the next model. The failed
   * attempt was already settled as a non-surface `assistant/attempt` event, so
   * nothing enters model-visible history and the step's user messages are not
   * re-appended.
   */
  async function onRequestError(payload, next) {
    const decision = await next();
    if (decision !== undefined && decision !== null) return decision;
    try {
      if (!config.enabled) return undefined;
      const agent = payload?.agent;
      const failure = payload?.failure;
      if (agent === undefined || failure === null || typeof failure !== 'object') return undefined;

      // A user or parent cancellation is not a model problem, and advancing the
      // pointer here would silently change the route the next request uses.
      if (payload.signal?.aborted === true || failure.code === 'ABORTED') return undefined;
      if (!isFailoverCode(failure.code)) return undefined;

      // The role is the one this manager routed the failed request as; with no
      // such record there is no chain to fail over within.
      const seen = usage.get(agent.id);
      const role = seen?.role;
      if (role === undefined) return undefined;
      // A pin belongs to the failed ATTEMPT, not merely to current live state.
      // This check precedes every cursor mutation and model.select(), while a
      // downstream same-model retry/compaction decision has already won above.
      if (seen.pinned === true || directiveForRole(agent, role) !== undefined) {
        log('info', `failover suppressed for ${shortId(agent.id)} (${role}): `
          + 'a direct message directive requires the specified model to remain unchanged');
        return undefined;
      }
      const models = effectiveModels(role);
      if (models.length < 2) return undefined;

      const stepKey = `${payload?.turn}:${payload?.step}`;
      let budget = stepSwitches.get(agent.id);
      if (budget === undefined || budget.key !== stepKey) {
        budget = { key: stepKey, switches: 0 };
        stepSwitches.set(agent.id, budget);
      }
      if (budget.switches >= MAX_SWITCHES_PER_STEP) return undefined;

      // Anchor on the failed attempt's own logged header rather than on a guess,
      // so the pointer moves from where the failure actually was.
      const header = probe(() => agent.session?.requestHeader?.()?.config);
      const failedAt = header === undefined
        ? Math.min(failover.get(failoverKey(agent.id, role)) ?? 0, models.length - 1)
        : models.findIndex((route) => sameSelection(route, header));

      const owner = roleOf(role)?.models.length > 0 ? role : 'execution';
      const rotating = config.pick === 'round-robin';
      let from;
      let to;
      if (failedAt < 0) {
        // DSH 0.2.x can run one step on a route that is not in this role's
        // list: a subagent's first step inherits its parent's route when the
        // claim seam did not yet know its label, and a role change mid-turn
        // only reaches the NEXT step. The pre-step has already selected the
        // role's own route for that next step — continue there rather than
        // treating the inherited route's failure as terminal. No cursor moves:
        // the route is simply the candidate the next claim would select.
        if (selectionModelOf(agent) === undefined) return undefined;
        const candidate = candidateForAgent(agent, role);
        const route = candidate?.route;
        if (route === undefined) return undefined;
        if (header !== undefined
          && route.provider === header.provider && route.model === header.model) return undefined;
        from = { provider: header.provider, model: header.model };
        to = route;
      } else {
        const nextIndex = rotating
          ? (failedAt + 1) % models.length
          : Math.min(failedAt + 1, models.length - 1);
        // `first` mode: the end of the chain is a terminal failure, not a wrap.
        if (!rotating && nextIndex === failedAt) return undefined;

        if (rotating) roundRobin.set(owner, nextIndex);
        else failover.set(failoverKey(agent.id, role), nextIndex);
        from = models[failedAt];
        to = models[nextIndex];
      }
      budget.switches += 1;
      // DSH 0.2.x fixes the route at step preparation, so a retry of THIS step
      // always reuses the failed model. Select the next route instead: it is
      // what the next request will use, and this step ends with its failure
      // rather than retrying a model that is already known to be down.
      const model = selectionModelOf(agent);
      let selected = false;
      if (model !== undefined) {
        try {
          model.select({
            provider: to.provider,
            model: to.model,
            ...(to.reasoningEffort === undefined ? {} : { reasoningEffort: to.reasoningEffort }),
          });
          managerSelected.delete(agent.id);
          managerSelected.set(agent.id, routeKey(to));
          selected = true;
        } catch (error) {
          log('warn', `failover could not select the next route: ${error?.message ?? error}`);
        }
        if (selected) {
          // The failed step cannot retry on the new route, so arm one automatic
          // continuation: without it the work would stop until the user sent
          // another message, and the new route would never get its request.
          noteFailoverContinuation(agent, { role, from, to, failure, signal: payload.signal });
        }
        log('warn', `failover: ${role} ${from.provider}/${from.model} failed (${failure.code}); `
          + `the step route is fixed at preparation, so the next request uses `
          + `${to.provider}/${to.model} (${budget.switches}/${MAX_SWITCHES_PER_STEP} this step)`
          + `${selected ? '; the manager will continue the task automatically after this turn ends' : ''}`);
        return undefined;
      }
      log('warn', `failover: ${role} ${from.provider}/${from.model} failed (${failure.code}); `
        + `re-running the step on ${to.provider}/${to.model} `
        + `(${budget.switches}/${MAX_SWITCHES_PER_STEP} switches this step)`);
      return { kind: 'retry' };
    } catch (error) {
      log('warn', `failover skipped: ${error?.message ?? error}`);
      return undefined;
    }
  }

  // -- update check ---------------------------------------------------------

  /** Drop every fallback timer the schedule armed; never throws. */
  function clearUpdateTimers() {
    const timers = updateTimers;
    updateTimers = [];
    for (const timer of timers) {
      try {
        clearTimeout(timer);
        clearInterval(timer);
      } catch {
        /* a half-cleared timer is already harmless */
      }
    }
  }

  /**
   * Arm the update-check schedule from the live config.
   *
   * The first check runs shortly after boot (never on the boot path itself),
   * then once per `update.intervalHours`; an explicit `0` means "boot only".
   * Prefers the cordis timer service when the composition provides one — those
   * timers are context-effect-managed and dispose with the plugin fiber — and
   * falls back to unref'd globals otherwise, so a test process can still exit.
   */
  function scheduleUpdateChecks() {
    clearUpdateTimers();
    if (!config.update.enabled) {
      if (updateState.status !== 'available') updateState = { status: 'disabled', at: Date.now() };
      return;
    }
    const arm = (repeat, delay) => {
      const run = () => void checkForUpdate().catch(() => {});
      const viaCordis = probe(() => (repeat
        ? (typeof ctx.interval === 'function' ? ctx.interval : undefined)
        : (typeof ctx.timeout === 'function' ? ctx.timeout : undefined)));
      if (viaCordis !== undefined) {
        viaCordis(run, delay);
        return;
      }
      const timer = repeat ? setInterval(run, delay) : setTimeout(run, delay);
      if (typeof timer?.unref === 'function') timer.unref();
      updateTimers.push(timer);
    };
    arm(false, UPDATE_FIRST_CHECK_DELAY_MS);
    const hours = config.update.intervalHours;
    if (hours > 0) {
      arm(true, Math.max(UPDATE_MIN_INTERVAL_MS, hours * 3_600_000));
    }
  }

  /**
   * Run one update check against the configured registry.
   *
   * Fetches the abbreviated packument, reads `dist-tags.latest`, and compares
   * it with this package's own version. Every failure path lands in
   * `updateState.status === 'error'` with a reason; none of them throws, and
   * none of them can touch routing.
   */
  function checkForUpdate() {
    if (updateInFlight !== undefined) return updateInFlight;
    updateInFlight = (async () => {
      if (!config.update.enabled) {
        updateState = { status: 'disabled', at: Date.now() };
        return updateState;
      }
      const registry = config.update.registry;
      const current = installedVersion();
      updateState = { status: 'checking', at: Date.now(), registry, current: current ?? undefined };
      try {
        if (current === null) throw new Error('this installation\'s version could not be read');
        if (typeof fetch !== 'function') throw new Error('no fetch in this runtime');
        const signal = timeoutSignal(UPDATE_FETCH_TIMEOUT_MS);
        const response = await fetch(`${registry}/${UPDATE_PACKAGE_PATH}`, {
          headers: { accept: 'application/vnd.npm.install-v1+json' },
          redirect: 'follow',
          ...(signal === undefined ? {} : { signal }),
        });
        if (response?.ok !== true) throw new Error(`HTTP ${response?.status ?? '(no status)'}`);
        const packument = await response.json();
        const latest = packument?.['dist-tags']?.latest;
        if (typeof latest !== 'string' || latest === '') {
          throw new Error('the packument carries no dist-tags.latest');
        }
        const order = compareVersions(latest, current);
        if (order === undefined) throw new Error(`unparseable version pair "${latest}" / "${current}"`);
        if (order > 0) {
          updateState = { status: 'available', at: Date.now(), current, latest, registry };
          log('warn', `update available: ${PACKAGE_NAME} ${current} -> ${latest} (checked ${registry}). `
            + `Run the model_manager tool with action "update" for the upgrade command, then restart. `
            + 'The settings card and the session-header chip show the same notice.');
        } else {
          updateState = { status: 'ok', at: Date.now(), current, latest, registry };
        }
      } catch (error) {
        updateState = {
          status: 'error',
          at: Date.now(),
          registry,
          current: current ?? undefined,
          reason: String(error?.message ?? error),
        };
        // A failed check is a diagnostic, not an alarm: offline deployments hit
        // this on every interval and a warn-per-hour would be noise.
        log('info', `update check failed (will retry on the interval): ${updateState.reason}`);
      }
      return updateState;
    })().finally(() => {
      updateInFlight = undefined;
    });
    return updateInFlight;
  }

  /** One compact status line for `routes`/`report`. */
  function updateStatusLine() {
    const state = updateState;
    const at = state.at === undefined ? '' : new Date(state.at).toISOString();
    switch (state.status) {
      case 'available':
        return `Update check: ${state.latest} AVAILABLE (installed ${state.current}, checked ${at}, ${state.registry}). `
          + 'Run model_manager with action "update" for the upgrade command.';
      case 'ok':
        return `Update check: up to date — ${state.current} (checked ${at}, ${state.registry}).`;
      case 'checking':
        return `Update check: in progress (since ${at}, ${state.registry}).`;
      case 'error':
        return `Update check: failed — ${state.reason} (checked ${at}). `
          + 'Run model_manager with action "update" to retry now.';
      case 'disabled':
        return 'Update check: disabled in config (update.enabled: false).';
      default:
        return 'Update check: not run yet in this process.';
    }
  }

  /** The full `model_manager` action-"update" report, forcing a fresh check. */
  async function updateAction() {
    await checkForUpdate();
    const state = updateState;
    const current = installedVersion();
    const lines = [
      'Model manager update check',
      '',
      `  installed : ${current ?? '(unreadable)'}`,
      `  latest    : ${state.latest ?? '(unknown)'}`,
      `  registry  : ${config.update.registry}`,
      `  checked   : ${state.at === undefined ? 'not yet' : new Date(state.at).toISOString()}`,
    ];
    if (state.status === 'available') {
      lines.push(`  verdict   : UPDATE AVAILABLE (${current} -> ${state.latest})`, '',
        'To upgrade, use Update on the Plugins page — it removes and reinstalls the',
        'package in one step — or run in a terminal:', '',
        `  dsh plugin --profile ${profileHint() ?? '<profile>'} remove ${PACKAGE_NAME}`,
        `  dsh plugin --profile ${profileHint() ?? '<profile>'} add ${PACKAGE_NAME}@latest`, '',
        'then restart the harness so the new version mounts. A plain add over the',
        'installed package is refused with already-installed (DSH 0.2.1-alpha.2+),',
        'so the remove must come first. Tell the user this upgrade is available',
        'and what command to run.');
    } else if (state.status === 'error') {
      lines.push(`  verdict   : CHECK FAILED — ${state.reason}`, '',
        'The check is retried on its interval; offline deployments keep this verdict.');
    } else if (state.status === 'disabled') {
      lines.push('  verdict   : DISABLED — set update.enabled: true to check.');
    } else if (state.status === 'checking') {
      lines.push('  verdict   : a concurrent check is in flight; re-run this action shortly.');
    } else {
      lines.push(`  verdict   : up to date (${current}).`);
    }
    return lines.join('\n');
  }

  // -- reporting ------------------------------------------------------------

  /**
   * Check whether the vision role's models can actually accept images.
   *
   * `inputModalities` is authoritative when present: absent means unknown, an
   * explicit list without `image` is a negative capability. Routing image work
   * to a model that declares no image input fails at request time, so this is
   * worth surfacing before it is discovered mid-task.
   */
  async function visionReport() {
    const models = effectiveModels('vision');
    if (models.length === 0) return { reason: 'no-routes', rows: [] };
    const llm = probe(() => ctx.get('llm'));
    if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return { reason: 'no-service', rows: [] };
    const rows = [];
    for (const route of models) {
      const label = `${route.provider}/${route.model}`;
      let info;
      try {
        info = await llm.resolveModelInfo(route.provider, route.model);
      } catch (error) {
        rows.push({ label, verdict: 'unresolved', detail: `could not resolve (${error?.message ?? error})` });
        continue;
      }
      const modalities = info?.inputModalities;
      if (!Array.isArray(modalities)) rows.push({ label, verdict: 'unknown', detail: 'image support not declared' });
      else if (modalities.includes('image')) rows.push({ label, verdict: 'ok', detail: 'accepts images' });
      else rows.push({
        label,
        verdict: 'no-images',
        detail: `declares ${modalities.join(', ') || 'nothing'} — image work routed here will fail`,
      });
    }
    return { reason: 'checked', rows };
  }

  /**
   * Check ONE provider/model route: does it exist, is it advertised, what input
   * modalities does its CONFIG declare, and — when asked — does it actually
   * answer a real request?
   *
   * Shared by the `model_manager` tool's action "check" and the optional POST
   * `CHECK_ROUTE_PATH` route, so both report the same facts in the same shape.
   * `llm` is taken explicitly (rather than read from the context here) to keep
   * the function testable and to let both callers own the "service missing"
   * branch: this function assumes a usable service and may throw.
   *
   * Shape (also the HTTP response body and the client half's render contract):
   *
   *   {
   *     provider, model,
   *     registered: boolean,        // listProviders() has an entry with id === provider
   *     advertised: boolean,        // listModels(provider) has an entry with id === model
   *     declared: {
   *       status: 'declared' | 'unknown' | 'unresolved' | 'unregistered',
   *       modalities: string[] | null, // null unless status === 'declared'
   *       detail?: string,             // 'unresolved' only: the LlmError code (or message)
   *     },
   *     modalities: string[] | null,   // DEPRECATED alias of declared.modalities
   *     probes?: {                     // only when probes were requested
   *       text?:  { status: 'ok' | 'error' | 'skipped', latencyMs?, detail?, reason? },
   *       image?: { status: 'ok' | 'error' | 'skipped', latencyMs?, detail?, reason? },
   *     },
   *   }
   *
   * `declared` is a CONFIG statement, never endpoint capability: the pi-ai
   * adapter's `inputModalities` is what the model entry declares (`input`), or
   * the provider's `defaultInput`, or `['text']`. A model that accepts images
   * without declaring them is `declared: { status: 'unknown' }` — that is why
   * the status vocabulary exists instead of a flat boolean. A route whose
   * `resolveModelInfo` throws is 'unresolved' and carries `error.code ??
   * error.message` as its detail, which is the only useful diagnosis there.
   *
   * `probes` is present ONLY when the caller requested at least one probe, and
   * a probe never runs for a route that cannot dispatch (unregistered): the
   * text probe is skipped there without a `reason` (the reason vocabulary is
   * reserved for the image probe's client-switched cases), the image probe
   * reports its own gate.
   */
  async function checkModelRoute(llm, provider, model, { probes, attachments } = {}) {
    const result = {
      provider,
      model,
      registered: false,
      advertised: false,
      // resolveModelInfo is never asked for an unregistered route: it would
      // throw NO_ADAPTER, and modalities are meaningless without an adapter.
      declared: { status: 'unregistered', modalities: null },
      modalities: null,
    };

    // Registration is a synchronous listing; a throwing list is "not
    // registered", never an exception that takes the route down.
    const providers = probe(() => llm.listProviders());
    result.registered = Array.isArray(providers)
      && providers.some((entry) => entry?.id === provider);

    // Advertisement is computed independently of registration: a provider can
    // list a model while its route still fails to resolve, and vice versa.
    try {
      const models = await llm.listModels(provider);
      result.advertised = Array.isArray(models)
        && models.some((entry) => entry?.id === model);
    } catch {
      result.advertised = false;
    }

    if (result.registered) {
      let info;
      let unresolved = false;
      try {
        info = await llm.resolveModelInfo(provider, model);
      } catch (error) {
        unresolved = true;
        result.declared = {
          status: 'unresolved',
          modalities: null,
          detail: String(error?.code ?? error?.message ?? error),
        };
      }
      if (!unresolved) {
        const modalities = info?.inputModalities;
        if (!Array.isArray(modalities)) {
          // An ABSENT key means "the adapter does not say", which is unknown —
          // deliberately not the same as an explicit text-only declaration.
          result.declared = { status: 'unknown', modalities: null };
        } else {
          // Canonical order regardless of how the adapter spelled the list:
          // text first, and only the two modalities this feature reports on.
          result.declared = {
            status: 'declared',
            modalities: ['text', 'image'].filter((name) => modalities.includes(name)),
          };
        }
      }
    }
    // Kept one release for a stale 0.8.0 page that still reads the flat field.
    result.modalities = result.declared.modalities;

    const wantText = probes !== null && typeof probes === 'object' && probes.text === true;
    const wantImage = probes !== null && typeof probes === 'object' && probes.image === true;
    if (wantText || wantImage) {
      const ran = {};
      // The image probe needs a text-only baseline from the SAME route: it
      // compares the image request's input-token count against the baseline
      // to detect a gateway that accepts the request but silently drops the
      // image. So an image probe always runs the text ping too — it is one
      // extra one-token request, and it is reported instead of hidden.
      const runText = wantText || wantImage;
      if (runText) {
        // Registered routes only: an unregistered one has no adapter to call,
        // and the text probe's result would be a manufactured error.
        ran.text = result.registered
          ? await probeText(llm, provider, model)
          : { status: 'skipped', detail: 'provider is not registered' };
      }
      if (wantImage) {
        // probeImage gates on the declared status BEFORE touching the
        // attachment store: a text-only config must not store anything.
        ran.image = await probeImage(llm, provider, model, result.declared, attachments);
      }
      result.probes = ran;
    }

    return result;
  }

  /**
   * Send one tiny generation through a route and classify the outcome.
   *
   * Shared by the text and image probes so the cost discipline has ONE source:
   *
   *   - `maxTokens: 1` belongs to the PREPARED call, never to the stream
   *     options. The dsh-llm service compares the stream options against the
   *     prepared `call.config` (provider/model/reasoningEffort/temperature/
   *     maxTokens/stop) and `call.stream` throws
   *     `LlmError('INVALID_PREPARED_CALL')` on any mismatch — so the options
   *     spread `call.config` verbatim and add only messages/purpose/signal.
   *     Re-setting maxTokens here is exactly the bug this shape prevents.
   *   - The stream is read to its TERMINAL chunk, not aborted on the first
   *     event: with `maxTokens: 1` the provider-side generation is one token
   *     either way, so reading to the finish costs nothing extra and is the
   *     only way to learn the verdict. Adapters deliver provider refusals as
   *     CHUNKS, not throws — pi-ai yields a `usage` chunk and then
   *     `{type:'finish', reason:{kind:'error', failure}}` for an endpoint
   *     400 (e.g. an OpenAI-compatible gateway's "only supports text
   *     modality"). A `usage` chunk proves NOTHING (errors carry one too);
   *     only content chunks prove the model responded, and the finish chunk
   *     decides ok vs refused. Aborting on the first chunk therefore reports
   *     a refusal as success — the exact bug this shape replaces.
   *   - `CHECK_PING_TIMEOUT_MS` bounds a route that never answers at all
   *     (overridable via `__DSH_MODEL_MANAGER_PROBE_TIMEOUT_MS__` for tests).
   *
   * No `sessionId` is set on purpose — the probe is not owned by a session, and
   * an internal LLMError rejects a session id it does not recognise.
   */
  async function runOneTokenProbe(llm, provider, model, messages) {
    const startedAt = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const timeoutMs = probeTimeoutMs();
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        /* an already-aborted controller is harmless */
      }
    }, timeoutMs);
    /** Chunk types that prove the model produced content. `usage` is
     * deliberately absent: an error event also emits one before its finish. */
    let sawContent = false;
    let finish;
    /** The last usage chunk's input token count, when the adapter reports one.
     * Diagnostic data only: the adapter's serialization (a text handle beside
     * each image, and gateways that drop images while billing the surrounding
     * text) makes this count meaningless as an image signal — the raw
     * `image_tokens` of the direct probe is the one exact source. */
    let inputTokens;
    try {
      const call = await llm.prepareCall({ provider, model, maxTokens: 1 }, controller.signal);
      const stream = call.stream({
        ...call.config,
        messages,
        purpose: 'model-manager:check',
        signal: controller.signal,
      });
      for await (const chunk of stream) {
        if (chunk === null || typeof chunk !== 'object') continue;
        if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta'
          || chunk.type === 'block-start' || chunk.type === 'block-end'
          || chunk.type === 'tool-call-delta') sawContent = true;
        if (chunk.type === 'usage' && chunk.usage !== null && typeof chunk.usage === 'object'
          && Number.isFinite(chunk.usage.inputTokens)) inputTokens = chunk.usage.inputTokens;
        if (chunk.type === 'finish') {
          finish = chunk;
          break;
        }
      }
    } catch (error) {
      if (timedOut) return { status: 'error', detail: 'timeout' };
      return { status: 'error', detail: String(error?.code ?? error?.message ?? error) };
    } finally {
      clearTimeout(timer);
    }
    if (finish !== undefined) {
      const reason = finish.reason;
      if (reason !== null && typeof reason === 'object') {
        if (reason.kind === 'error') {
          const failure = reason.failure;
          const code = failure !== null && typeof failure === 'object' && failure.code !== undefined
            ? String(failure.code) : 'ERROR';
          // The gateway's message is the sentence a person needs ("The current
          // model only supports text modality …"); keep it, bounded.
          const message = failure !== null && typeof failure === 'object'
            && typeof failure.message === 'string' && failure.message !== ''
            ? ` — ${failure.message.slice(0, 300)}` : '';
          return { status: 'error', detail: `${code}${message}` };
        }
        if (reason.kind === 'aborted' && timedOut) return { status: 'error', detail: 'timeout' };
      }
      if (sawContent) return { status: 'ok', latencyMs: Date.now() - startedAt, inputTokens };
      return { status: 'error', detail: 'empty stream' };
    }
    if (sawContent) return { status: 'ok', latencyMs: Date.now() - startedAt, inputTokens };
    return { status: 'error', detail: timedOut ? 'timeout' : 'empty stream' };
  }

  /** The probe timeout, with a test seam mirroring the client's delay seam. */
  function probeTimeoutMs() {
    const override = typeof globalThis === 'object' && globalThis !== null
      ? globalThis.__DSH_MODEL_MANAGER_PROBE_TIMEOUT_MS__ : undefined;
    return typeof override === 'number' && Number.isFinite(override) && override >= 0
      ? override : CHECK_PING_TIMEOUT_MS;
  }

  /** Text probe: does the route answer a one-token text generation? */
  async function probeText(llm, provider, model) {
    return runOneTokenProbe(llm, provider, model, [
      { role: 'user', content: [{ type: 'text', text: 'ping' }] },
    ]);
  }

  /**
   * Direct endpoint probe: ask the provider's own gateway, bypassing DSH's
   * declared-config gate entirely.
   *
   * "Which inputs does this model take" is a question about the ENDPOINT, and
   * the llm-stream path can never answer it for a text-only-declared model
   * (pi-ai refuses image content locally before dispatch). So this path talks
   * to the gateway the way pi-ai's openai-completions serializer would: the
   * profile's `baseURL` + credential come from the LIVE settings document
   * (`settings.describe()` carries the unredacted `providers` dict — the
   * `apiKeyEnv` it names is resolved through the credentials service, never
   * stored), the request is one chat completion with the 16×16 probe PNG as a
   * data URL, and the RAW usage answers exactly:
   *
   *   - an HTTP error (e.g. a text-only model's 400 "only supports text
   *     modality") → `error` with the gateway's own code and message;
   *   - `usage.prompt_tokens_details.image_tokens > 0` → `ok` — the image was
   *     really counted as input (this field is exactly what the llm-stream
   *     path cannot see);
   *   - a 200 without counted image tokens → `ignored` — the gateway dropped
   *     the image silently.
   *
   * Returns `undefined` whenever the direct route is unavailable — no settings
   * service, no `llm-pi-ai` row, no profile for this provider, a protocol
   * other than openai-completions, or no `baseURL` — so the caller falls back
   * to its honest skip. A named-but-unresolvable credential is an ERROR, not a
   * fall-back: the user must know the key is missing.
   */
  async function probeImageDirect(provider, model) {
    try {
      const settings = probe(() => ctx.get('settings'));
      if (settings === undefined || typeof settings.describe !== 'function') return undefined;
      const rows = settings.describe();
      if (!Array.isArray(rows)) return undefined;
      const row = rows.find((entry) => entry !== null && typeof entry === 'object'
        && entry.ns === 'llm-pi-ai');
      const providers = row !== undefined && row.value !== null && typeof row.value === 'object'
        ? row.value.providers : undefined;
      const profile = providers !== null && typeof providers === 'object'
        ? providers[provider] : undefined;
      if (profile === null || typeof profile !== 'object') return undefined;
      const api = typeof profile.api === 'string' && profile.api !== ''
        ? profile.api : 'openai-completions';
      if (api !== 'openai-completions') return undefined;
      const baseURL = typeof profile.baseURL === 'string'
        ? profile.baseURL.trim().replace(/\/+$/, '') : '';
      if (baseURL === '') return undefined;
      let apiKey;
      const apiKeyEnv = typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv : '';
      if (apiKeyEnv !== '') {
        const credentials = probe(() => ctx.get('credentials'));
        if (credentials === undefined || typeof credentials.resolve !== 'function') return undefined;
        try {
          apiKey = (await credentials.resolve(apiKeyEnv))?.value;
        } catch {
          apiKey = undefined;
        }
        if (typeof apiKey !== 'string' || apiKey === '') {
          return { status: 'error', detail: `credential ${apiKeyEnv} is not set` };
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => {
        try { controller.abort(); } catch { /* already aborted */ }
      }, CHECK_PING_TIMEOUT_MS);
      const startedAt = Date.now();
      try {
        const response = await fetch(`${baseURL}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
          },
          body: JSON.stringify({
            model,
            max_tokens: 1,
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: 'ping' },
                { type: 'image_url', image_url: { url: `data:image/png;base64,${CHECK_MODEL_PROBE_PNG}` } },
              ],
            }],
          }),
          signal: controller.signal,
        });
        let body;
        try {
          body = await response.json();
        } catch {
          body = undefined;
        }
        if (!response.ok || (body !== null && typeof body === 'object' && body.error !== undefined)) {
          const failure = body !== null && typeof body === 'object' && body.error !== null
            && typeof body.error === 'object' ? body.error : undefined;
          const code = typeof failure?.code === 'string' && failure.code !== ''
            ? failure.code : `HTTP ${response.status}`;
          const message = typeof failure?.message === 'string' && failure.message !== ''
            ? ` — ${failure.message.slice(0, 300)}` : '';
          return { status: 'error', detail: `${code}${message}` };
        }
        const imageTokens = body?.usage?.prompt_tokens_details?.image_tokens;
        if (Number.isFinite(imageTokens) && imageTokens > 0) {
          return { status: 'ok', latencyMs: Date.now() - startedAt, detail: `image counted (${imageTokens} tokens)` };
        }
        return {
          status: 'ignored',
          detail: 'the endpoint accepted the request but did not count the image in its input — '
            + 'the image is probably dropped silently, so this route must not be treated as image-capable',
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      if (error?.name === 'AbortError') return { status: 'error', detail: 'timeout' };
      return { status: 'error', detail: String(error?.code ?? error?.message ?? error) };
    }
  }

  /**
   * Image probe: what does the ENDPOINT do with an image for this model?
   *
   * 实测 is independent of DSH's declared config by design: the DIRECT
   * gateway probe runs first whenever the provider is probeable — its raw
   * usage's `image_tokens` is the only exact signal, and it answers for any
   * declared (or unresolved) route. When it is unavailable (no settings
   * profile, a non-completions protocol, no baseURL) the probe falls back to
   * the llm stream, which requires the config to declare image (pi-ai
   * refuses image content locally otherwise) and an attachment store; that
   * path reports request completion only — it CANNOT detect a silent drop,
   * because the adapter bills a text handle beside the image whether or not
   * the gateway keeps the image. `reason` is the client half's switch key and
   * is restricted to `image-not-enabled`, `route-unresolved` and
   * `no-attachments`; a skip always carries a human sentence in `detail`.
   */
  async function probeImage(llm, provider, model, declared, attachments) {
    // The direct gateway probe answers FIRST, whatever DSH's config says —
    // the whole point of 实测 is to check the endpoint independently. It is
    // also the only path that sees the raw usage's `image_tokens`, and every
    // other signal is provably lying on silent-drop gateways: pi-ai
    // serializes an image request as the image part PLUS a text handle
    // ("Image …; request preview WxHpx …"), so the llm-stream input-token
    // count inflates even when the gateway drops the image (glm-5 live:
    // 6 input tokens direct, 171 through the adapter, image_tokens absent
    // both times) — the old "count above the text baseline" heuristic could
    // never detect that.
    const direct = await probeImageDirect(provider, model);
    if (direct !== undefined) return direct;
    if (declared?.status === 'unresolved') {
      return {
        status: 'skipped',
        reason: 'route-unresolved',
        detail: String(declared.detail),
      };
    }
    const declaresImage = declared?.status === 'declared'
      && Array.isArray(declared.modalities)
      && declared.modalities.includes('image');
    if (!declaresImage) {
      return {
        status: 'skipped',
        reason: 'image-not-enabled',
        detail: 'the config declares no image input (so DSH would refuse image '
          + 'content before dispatch) and this provider cannot be probed directly',
      };
    }
    if (attachments === undefined || attachments === null
      || typeof attachments.saveImages !== 'function') {
      return {
        status: 'skipped',
        reason: 'no-attachments',
        detail: 'this composition has no durable attachment store, so an image request cannot be built',
      };
    }

    let ref;
    try {
      // `data` MUST be bytes: the attachment-local store measures
      // `input.data.byteLength` and digests the bytes, so a base64 STRING would
      // be stored as a text blob (or refused). Content-addressed storage also
      // means repeated probes of this same pixel store exactly one blob.
      const saved = await attachments.saveImages([{
        type: 'image',
        mediaType: 'image/png',
        data: Buffer.from(CHECK_MODEL_PROBE_PNG, 'base64'),
        name: 'model-manager-probe.png',
      }]);
      ref = Array.isArray(saved) ? saved[0] : undefined;
    } catch (error) {
      return { status: 'error', detail: String(error?.code ?? error?.message ?? error) };
    }

    return runOneTokenProbe(llm, provider, model, [{
      role: 'user',
      content: [
        { type: 'text', text: 'ping' },
        // `{ type: 'image', attachment: ref }` is the ONLY image block shape the
        // pi-ai adapter converts — it reads `block.attachment.attachmentId`;
        // there is no inline-data variant.
        { type: 'image', attachment: ref },
      ],
    }]);
  }

  /**
   * Serve one Model check over HTTP.
   *
   * `POST CHECK_ROUTE_PATH`, body
   * `{ provider, model, probes?: { text?: boolean, image?: boolean } }`.
   *
   * Backward compat: the old 0.8.0 client sent a top-level `live: true`; it is
   * accepted and read as `probes: { text: true }`. The `live` boolean check
   * stays in force (a non-boolean is still a 400) because an old page relies on
   * the message, and a probe is never run on a guess.
   *
   * Always answers with JSON; a failed probe is DATA (200 with
   * `probes.text.status: "error"`), never a server error. 503 is reserved for a
   * composition whose llm service cannot do what the request asks (a probe
   * needs `prepareCall`; listing and resolving do not). Nothing here may throw
   * synchronously: the route is wired as `void handleCheckRequest(req, res)`.
   */
  async function handleCheckRequest(req, res) {
    const respond = (status, body) => {
      try {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      } catch {
        /* the connection may already be gone; nothing else to do */
      }
    };
    try {
      if (req?.method !== 'POST') {
        respond(405, { error: 'method not allowed' });
        return;
      }

      // No service middleware parses a body for us: collect it here, capped so
      // a runaway request cannot make the host buffer something large.
      let raw = '';
      let bytes = 0;
      try {
        for await (const chunk of req) {
          const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          bytes += Buffer.byteLength(text);
          if (bytes > CHECK_BODY_LIMIT_BYTES) {
            respond(413, { error: 'body too large' });
            return;
          }
          raw += text;
        }
      } catch {
        respond(400, { error: 'invalid JSON body' });
        return;
      }

      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        respond(400, { error: 'invalid JSON body' });
        return;
      }
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        respond(400, { error: 'invalid JSON body' });
        return;
      }

      const provider = typeof payload.provider === 'string' ? payload.provider.trim() : '';
      const model = typeof payload.model === 'string' ? payload.model.trim() : '';
      if (provider === '' || model === '') {
        respond(400, { error: 'provider and model are required' });
        return;
      }
      // A top-level `live` is the 0.8.0 spelling of `probes: { text: true }`;
      // anything present that is not a boolean is a caller mistake, not a
      // value to coerce.
      if (payload.live !== undefined && typeof payload.live !== 'boolean') {
        respond(400, { error: 'live must be a boolean' });
        return;
      }

      // `probes` is a plain object of booleans. Unknown keys inside it are
      // ignored on purpose: a newer client may send a probe this host does not
      // know, and refusing the whole check over that would be worse than
      // checking what this host can.
      const requested = {};
      if (payload.probes !== undefined) {
        const raw = payload.probes;
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          respond(400, { error: 'probes must be an object' });
          return;
        }
        for (const key of ['text', 'image']) {
          if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
            respond(400, { error: `probes.${key} must be a boolean` });
            return;
          }
          if (raw[key] === true) requested[key] = true;
        }
      }
      if (payload.live === true) requested.text = true;
      const needPrepareCall = requested.text === true || requested.image === true;

      const llm = probe(() => ctx.get('llm'));
      if (!llmServiceReady(llm, needPrepareCall)) {
        respond(503, { error: 'llm service unavailable' });
        return;
      }

      const result = await checkModelRoute(llm, provider, model, {
        probes: requested,
        attachments: probe(() => ctx.get('attachments')),
      });
      respond(200, result);
    } catch (error) {
      respond(500, { error: String(error?.message ?? error) });
    }
  }

  /**
   * Read the tool's `probe` (or the deprecated `live`) into a request object.
   *
   * An explicit `probe` always wins, including "none": that is how a caller
   * says "no probes" even when an older invocation also set `live: true`.
   * `live` is kept as the same thing as `probe: "text"` so a stored tool call
   * from 0.8.0 keeps working.
   */
  function probeRequestOf(args) {
    const name = typeof args?.probe === 'string' ? args.probe.trim() : '';
    if (name === 'both') return { text: true, image: true };
    if (name === 'text') return { text: true };
    if (name === 'image') return { image: true };
    if (name === 'none') return {};
    return args?.live === true ? { text: true } : {};
  }

  /** The `model_manager` action-"check" report (plain aligned text). */
  async function checkAction(args) {
    const provider = typeof args?.provider === 'string' ? args.provider.trim() : '';
    const model = typeof args?.model === 'string' ? args.model.trim() : '';
    if (provider === '' || model === '') {
      return 'usage: model_manager { action: "check", provider: "<provider>", model: "<model>", '
        + 'probe?: "none" | "text" | "image" | "both" }\n\n'
        + 'Both provider and model are required — the route key and exact model id as the catalog '
        + 'spells them (action "routes" and the llm directory show them). probe is optional and '
        + 'defaults to "none"; each real probe streams at most one token (it aborts on the first '
        + 'chunk), so probe "text" verifies that the route answers and probe "image" verifies that '
        + 'an image attachment is dispatched to it. live is deprecated — it now means '
        + 'probe: "text".';
    }
    const requested = probeRequestOf(args);
    const needPrepareCall = requested.text === true || requested.image === true;
    const llm = probe(() => ctx.get('llm'));
    if (!llmServiceReady(llm, needPrepareCall)) {
      return 'Model check unavailable: this composition exposes no usable llm service, '
        + 'so a provider/model route cannot be inspected.';
    }
    const result = await checkModelRoute(llm, provider, model, {
      probes: requested,
      attachments: probe(() => ctx.get('attachments')),
    });

    // `declared` is a CONFIG statement on every status, and the report says so:
    // an adapter that accepts images without declaring them still reads
    // "unknown", not "text only".
    let declaredText;
    if (result.declared.status === 'declared') {
      const list = Array.isArray(result.declared.modalities) ? result.declared.modalities.join(', ') : '';
      declaredText = list === '' ? 'none declared' : list;
    } else if (result.declared.status === 'unresolved') {
      declaredText = `unresolved (${result.declared.detail})`;
    } else if (result.declared.status === 'unknown') {
      declaredText = 'unknown';
    } else {
      declaredText = 'unregistered';
    }
    const lines = [
      `Model check — ${result.provider}/${result.model}`,
      '',
      `  registered : ${result.registered ? 'yes' : 'no'}`,
      `  advertised : ${result.advertised ? 'yes' : 'no'}`,
      `  declared   : ${declaredText}   (config: what the adapter declares, not a tested endpoint capability)`,
    ];
    // One line for every probe that ran or was skipped, omitted entirely when
    // none was requested: "no probes" and "probes were all skipped" must not
    // read the same.
    if (result.probes !== undefined) {
      const parts = [];
      for (const key of ['text', 'image']) {
        const entry = result.probes[key];
        if (entry === undefined) continue;
        if (entry.status === 'ok') {
          const latency = typeof entry.latencyMs === 'number' ? ` (${entry.latencyMs} ms)` : '';
          parts.push(`${key} ok${latency}`);
        } else if (entry.status === 'error') {
          parts.push(`${key} error (${entry.detail ?? 'failed'})`);
        } else if (entry.status === 'ignored') {
          parts.push(`${key} ignored (${entry.detail ?? 'image not counted in input'})`);
        } else {
          parts.push(`${key} skipped (${entry.reason ?? entry.detail ?? 'not run'})`);
        }
      }
      if (parts.length > 0) lines.push(`  probes     : ${parts.join(' · ')}`);
    }
    return lines.join('\n');
  }

  /**
   * Whether the Host composed this plugin's Web client half into the browser
   * boot graph.
   *
   * The configuration card is contributed at runtime by the client half, so a
   * missing card is either a composition problem — which this reports exactly —
   * or a browser page that predates the current composition, which this cannot
   * see and which a reload fixes.
   */
  async function clientStatus() {
    const modules = probe(() => ctx.get('clientModules'));
    if (modules === undefined) {
      return 'Web client half\n\n  unavailable — this composition has no clientModules service, so no\n'
        + '  Web client half can be mounted at all.';
    }
    const graph = probe(() => (typeof modules.graph === 'function' ? modules.graph() : undefined));
    const entries = Array.isArray(graph?.entries) ? graph.entries : [];
    const ids = entries.map((entry) => entry?.id).filter((id) => typeof id === 'string');
    const mine = ids.filter((id) => id === PACKAGE_NAME || id.startsWith(`${PACKAGE_NAME}/`));
    const served = probe(() => (typeof modules.clientPath === 'function' ? modules.clientPath(PACKAGE_NAME) : undefined));
    const lines = [
      'Web client half',
      '',
      `  graph revision : ${typeof graph?.rev === 'string' ? graph.rev : '(unknown)'}`,
      `  graph rows     : ${ids.length}`,
      `  this package   : ${mine.length > 0 ? `PRESENT (${mine.join(', ')})` : 'ABSENT'}`,
      `  bundle route   : ${typeof served === 'string' ? served : '(not served)'}`,
      `  row id / ns    : ${ROW_ID}`,
      // The Host's settings.describe() skips any entry without a Config schema,
      // and a namespace it does not serve can never satisfy whileServed — so an
      // undefined Config would silently remove both the auto form and the
      // Settings card while routing kept working. Report it explicitly.
      `  Config schema  : ${Config === undefined
        ? 'UNDEFINED — no settings namespace is served for this row, so neither the auto-generated form nor the Settings card can appear (schemastery did not resolve)'
        : 'exported'}`,
      `  settings svc   : ${probe(() => ctx.get('settings')) === undefined ? 'absent' : 'present'}`,
    ];

    // Serve the graph row's own URL through the Host's bundle handler. This is
    // the same fetch the browser makes (minus auth), so it settles whether the
    // bundle is reachable and intact without needing the browser console.
    const row = entries.find((entry) => entry !== null && typeof entry === 'object'
      && typeof entry.id === 'string'
      && (entry.id === PACKAGE_NAME || entry.id.startsWith(`${PACKAGE_NAME}/`)));
    const url = typeof row?.url === 'string' ? row.url : undefined;
    lines.push(`  graph url      : ${url ?? '(none)'}`);
    if (url !== undefined && typeof modules.fetchBundle === 'function') {
      try {
        const absolute = url.startsWith('http') ? url : `http://localhost/${url.replace(/^\/+/, '')}`;
        const response = await modules.fetchBundle(new Request(absolute));
        const body = typeof response.text === 'function' ? await response.text() : '';
        const registers = body.includes(`'${PACKAGE_NAME}'`) || body.includes(`"${PACKAGE_NAME}"`);
        lines.push(`  self-fetch     : HTTP ${response.status}, ${body.length} bytes`);
        lines.push(`  module loader  : ${body.includes('__ModuleLoader__') ? 'present' : 'MISSING'}`);
        lines.push(`  registers id   : ${registers ? 'yes' : 'NO'}`);
        if (response.status !== 200 || !registers) {
          lines.push('', '  The Host did not serve a usable bundle, so the browser cannot load this');
          lines.push('  client half. That is a packaging problem, not a page-cache problem.');
        } else {
          lines.push('', '  The Host serves a usable bundle. If no card appears, the open page');
          lines.push('  predates this composition, or the client half threw while applying —');
          lines.push('  check the browser console for lines starting with "[model-manager]".');
        }
      } catch (error) {
        lines.push(`  self-fetch     : FAILED (${error?.message ?? error})`);
      }
    }

    // Whether the settings namespace this plugin writes to is actually served,
    // which is the gate the Settings card registers behind.
    const namespaces = probe(() => {
      const settings = ctx.get('settings');
      if (settings === undefined || typeof settings.describe !== 'function') return undefined;
      const described = settings.describe({ redactSecrets: true });
      return Array.isArray(described)
        ? described.map((item) => item?.ns).filter((ns) => typeof ns === 'string')
        : undefined;
    });
    if (namespaces === undefined) {
      lines.push('', '  settings namespaces: unavailable (no settings service).');
    } else {
      lines.push('', `  settings namespaces served (${namespaces.length}): ${namespaces.join(', ') || '(none)'}`);
      lines.push(`  ours (${ROW_ID}) served: ${namespaces.includes(ROW_ID) ? 'YES' : 'NO — the Settings card cannot register'}`);
    }
    return lines.join('\n');
  }

  function roleTable() {
    const lines = ['Role          effective model(s)'];
    lines.push('----------  ------------------------------------------');
    for (const key of ROLE_NAMES) {
      const role = roleOf(key);
      const models = effectiveModels(key);
      const via = role.models.length === 0 && models.length > 0 ? '  (via execution)' : '';
      const detail = models.length === 0
        ? '(unconfigured — passes through)'
        : models.map((route) => `${route.provider}/${route.model}${route.reasoningEffort ? ` (${route.reasoningEffort})` : ''}`).join(', ');
      lines.push(`${key.padEnd(12)}  ${detail}${via}`);
      if (role.note !== undefined) lines.push(`${' '.repeat(14)}note: ${role.note}`);
    }
    return lines.join('\n');
  }

  function allowListBlock() {
    const selection = readAllowList(ctx);
    if (selection.error !== undefined) {
      return 'Allow-list: the subagent model-selection settings refused to report its routes:\n'
        + `  ${selection.error}\n`
        + 'Fix `subagent-model-selection-settings` in the profile patch (an enabled policy needs a\n'
        + 'non-empty `allowedModels`), then reload.';
    }
    if (selection.unavailable === true) {
      return 'Allow-list: unavailable (no subagent model-selection settings service in this composition).';
    }
    if (!selection.enabled) {
      return 'Allow-list: model selection is DISABLED — subagents cannot select a model at all.\n'
        + 'Enable `subagent-model-selection-settings` in the profile patch to use role routing.';
    }
    const allowed = new Set(selection.allowed.map(routeKey));
    const rows = [];
    const missing = [];
    const seenMissing = new Set();
    for (const key of ROLE_NAMES) {
      // Audit the route the role will actually use, including the vision
      // fallback onto execution. Per-role rows stay, but the missing-route list
      // is deduplicated: the fallback would otherwise emit the same route twice,
      // and a repeated `allowedModels` entry is rejected by the harness.
      for (const route of effectiveModels(key)) {
        const ok = allowed.has(routeKey(route));
        rows.push(`  ${ok ? 'allowed  ' : 'BLOCKED  '} ${key.padEnd(10)} ${route.provider}/${route.model}`);
        const id = routeKey(route);
        if (!ok && !seenMissing.has(id)) {
          seenMissing.add(id);
          missing.push({ key, route });
        }
      }
    }
    const head = `Allow-list: enabled, ${selection.allowed.length} route(s) currently dispatchable`;
    if (rows.length === 0) return `${head}\n  (no role routes configured)`;
    if (missing.length === 0) return `${head}\n${rows.join('\n')}\n  All role routes are allow-listed.`;
    const yaml = missing
      .map(({ route }) => `      - provider: ${route.provider}\n        model: ${route.model}`)
      .join('\n');
    return `${head}\n${rows.join('\n')}\n\n`
      + `${missing.length} role route(s) are not in the subagent allow-list.\n`
      + 'This does NOT block role routing: the harness gates only *explicit* model-facing\n'
      + 'choices, and the manager routes pure-inheritance delegations at request time. What\n'
      + 'it does affect: an agent that names one of these routes explicitly will be refused,\n'
      + 'and the route will not appear in `list_subagent_models`. Add them to\n'
      + '`subagent-model-selection-settings` (`.allowedModels`) — in the profile patch, or on\n'
      + 'the Subagent settings page — to make them selectable:\n\n'
      + `${yaml}`;
  }

  async function report() {
    await refreshCatalog();
    const rows = [];
    for (const [childId, facts] of catalog) {
      rows.push({ childId, facts, seen: usage.get(childId) });
    }
    // Include any routed subagent the catalog did not surface.
    for (const [sessionId, seen] of usage) {
      if (!seen?.isSubagent) continue;
      if (rows.some((row) => row.childId === sessionId)) continue;
      rows.push({ childId: sessionId, facts: undefined, seen });
    }
    // The top-level agents: the only place the manager's decision about the main
    // role is visible at all. Without it this report answers which model each
    // child got and never says what served the conversation you are typing in —
    // exactly the question the explicit-selection rule raises.
    const topRows = [];
    for (const [sessionId, seen] of usage) {
      // A missing `seen` would take the whole report down on the first field
      // read below, and the subagent loop above already guards for it.
      if (!seen || seen.isSubagent) continue;
      topRows.push({ sessionId, seen });
    }
    if (rows.length === 0 && topRows.length === 0 && sessionModes.size === 0) {
      return 'No subagents observed yet in this process.\n\n'
        + 'Delegate some work, then run this report again. Model usage is recorded per\n'
        + 'delegation at request time, so it works whether routing applied or passed through.\n\n'
        + roleTable()
        // The empty report still carries an available-update notice: it is the
        // one line a model reading this report should relay unprompted.
        + (updateState.status === 'available' ? `\n${updateStatusLine()}` : '');
    }
    rows.sort((a, b) => String(a.childId).localeCompare(String(b.childId)));
    const lines = [];
    if (topRows.length > 0) {
      topRows.sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId)));
      lines.push(`Top-level agents — ${topRows.length}`, '');
      lines.push('session      role       model                            reason                                       status    the session model was');
      lines.push('-----------  ---------  -------------------------------  -------------------------------------------  --------  --------------------------------');
      for (const row of topRows) {
        const live = probe(() => ctx.get('agents')?.get?.(row.sessionId));
        const status = live === undefined ? 'inactive' : String(live.status ?? 'live');
        // A composer selection is an origin fact, not a routing veto. Lasting
        // pins come only from direct user messages and are listed separately.
        const origin = live === undefined
          ? 'unknown, agent no longer live'
          : selectionWasExplicit(live)
            ? 'composer pick; automatic routing still applies'
            : 'deployment default; automatic routing applies';
        lines.push([
          shortId(row.sessionId),
          String(row.seen.role ?? '?').padEnd(9),
          `${row.seen.provider}/${row.seen.model}`.padEnd(31),
          String(row.seen.reason ?? '-').padEnd(43),
          status.padEnd(8),
          origin,
        ].join('  '));
      }
      lines.push('');
      lines.push('Composer selections do not lock the top-level route. Automatic role routing applies');
      lines.push('unless a direct user message pins the role with @model or @provider/model.');
      const directiveRows = topRows.flatMap((row) => {
        const live = probe(() => ctx.get('agents')?.get?.(row.sessionId));
        return live === undefined ? [] : directiveSummary(live)
          .map((summary) => `${shortId(row.sessionId)}  ${summary}`);
      });
      if (directiveRows.length > 0) {
        lines.push('', 'Message model directives (persist for the session):', ...directiveRows);
      }
      const skillTriggers = topRows.filter((row) => typeof row.seen.trigger === 'string'
        && row.seen.trigger.startsWith('skill:')
        && row.seen.reason !== 'manager disabled (observed only)');
      if (skillTriggers.length > 0) {
        lines.push('');
        lines.push('Planning skill trigger: ' + skillTriggers
          .map((row) => `${shortId(row.sessionId)} → ${row.seen.trigger.slice('skill:'.length)}`)
          .join(', '));
        lines.push('These sessions invoked a planning skill, so they route to the planning tier for');
        lines.push('the rest of the session, like plan mode, unless that role has a message pin.');
      }
      const commandTriggers = topRows.filter((row) => typeof row.seen.trigger === 'string'
        && row.seen.trigger.startsWith('command:')
        && row.seen.reason !== 'manager disabled (observed only)');
      // One block per one-turn command, matched by the recorded ROLE rather
      // than the trigger's name text: a Settings rename after the fact must
      // not orphan a row. A top-level turn only ever lands on `vision` via
      // /readimage now that the quick/hard commands record `mode:` triggers
      // (plan mode and planning skills never record a command: trigger).
      for (const command of TURN_COMMANDS) {
        if (command.mode === true) continue;
        const rows = commandTriggers.filter((row) => row.seen.role === command.role);
        if (rows.length === 0) continue;
        lines.push('');
        lines.push(command.reportLabel + ' ' + rows
          .map((row) => `${shortId(row.sessionId)} → /${row.seen.trigger.slice('command:'.length)}`)
          .join(', '));
        lines.push(`The last turn of these sessions carried the ${command.feature} gesture, so it ran on the`);
        lines.push(`${command.role} role for that one turn; the next message without it routes normally again.`);
      }
      lines.push('');
    }
    // The sticky quick/hard modes, one line per session currently latched.
    // The live map is the truth here, not the last recorded trigger: a mode
    // latched but not yet routed (the button was clicked between turns)
    // still belongs in the report, and `agent/disposed` keeps the map free
    // of sessions that can no longer run.
    if (sessionModes.size > 0) {
      const modeLines = [...sessionModes.entries()]
        .map(([id, mode]) => `${shortId(id)} → ${mode.command.modeId} (every turn on the `
          + `${mode.command.role} role until turned off)`)
        .join(', ');
      lines.push('Quick/Hard mode: ' + modeLines);
      lines.push('');
    }
    if (rows.length > 0) {
      lines.push(`Subagent model report — ${rows.length} subagent(s)`, '');
      lines.push('child       role       model                            reason                                       status    label');
      lines.push('----------  ---------  -------------------------------  -------------------------------------------  --------  --------------------');
    }
    for (const row of rows) {
      const model = row.seen ? `${row.seen.provider}/${row.seen.model}` : '(not yet routed)';
      const live = probe(() => ctx.get('agents')?.get?.(row.childId));
      const status = live === undefined ? 'inactive' : String(live.status ?? 'live');
      lines.push([
        shortId(row.childId),
        String(row.seen?.role ?? '?').padEnd(9),
        model.padEnd(31),
        String(row.seen?.reason ?? '-').padEnd(43),
        status.padEnd(8),
        quoteLabel(row.facts?.label ?? row.seen?.label),
      ].join('  '));
    }
    lines.push('');
    lines.push(`mode: ${config.strategy.mode}`);
    lines.push('');
    lines.push('Subagent requests by role/model:');
    const totals = new Map();
    for (const [, seen] of usage) {
      if (!seen?.isSubagent) continue;
      const key = `${seen.role ?? '?'}  ${seen.provider}/${seen.model}`;
      const entry = totals.get(key) ?? { requests: 0, children: 0 };
      entry.requests += seen.requests ?? 1;
      entry.children += 1;
      totals.set(key, entry);
    }
    if (totals.size === 0) lines.push('  (nothing routed yet)');
    else {
      for (const [key, entry] of [...totals].sort()) {
        lines.push(`  ${String(entry.requests).padStart(4)} req / ${String(entry.children).padStart(2)} subagent(s)  ${key}`);
      }
    }
    // Only an AVAILABLE update is worth a report line: the full status lives in
    // `routes` and action "update", and a per-report "up to date" would be noise.
    if (updateState.status === 'available') {
      lines.push('', updateStatusLine());
    }
    return lines.join('\n');
  }

  async function routes() {
    await refreshModelCatalog();
    const vision = await visionReport();
    const visionBlock = vision.reason === 'no-service'
      ? 'Vision role: not checked (no llm service in this composition).'
      : vision.reason === 'no-routes'
        ? 'Vision role: no route configured, so image-labelled delegations have no dedicated model\n'
          + '  and will simply inherit the delegating parent\'s route.'
        : [
          'Vision role (image capability):',
          ...vision.rows.map((row) => {
            const tag = row.verdict === 'ok' ? 'ok        '
              : row.verdict === 'no-images' ? 'NO IMAGES '
                : row.verdict === 'unknown' ? 'unknown   ' : 'unresolved';
            return `  ${tag} ${row.label} — ${row.detail}`;
          }),
        ].join('\n');
    const liveAgents = probe(() => ctx.get('agents')?.list?.());
    const activeDirectives = (Array.isArray(liveAgents) ? liveAgents : []).flatMap((agent) =>
      directiveSummary(agent).map((summary) => `  ${shortId(agent?.id)}  ${summary}`));
    const directiveBlock = activeDirectives.length === 0
      ? 'Message directives: no active pins observed. Pin a role in Chinese or English, for example\n'
        + '  主模型请使用@kimi-k3.1-pro，理解模型用@glm-5.3-prime\n'
        + '  Use @kimi-k3.1-pro as the main model and @glm-5.3-prime as the understanding model.'
      : ['Message directives (session-persistent; unspecified roles remain automatic):',
        ...activeDirectives,
        '  Later “keep the previous model assignments” messages preserve these pins; a new',
        '  assignment overrides one role, and an explicit automatic-routing request clears it.'].join('\n');
    return [
      'Model manager roles',
      '',
      `Enabled: ${config.enabled ? 'yes' : 'NO — observing and reporting only, no route is rewritten'}`,
      '',
      `Selection: ${config.pick === 'round-robin'
        ? 'round-robin — every role rotates across its own list'
        : 'first — every role starts at its top model and fails over down its list'} (one strategy for all roles)`,
      '',
      roleTable(),
      '',
      `Strategy mode: ${config.strategy.mode}`
        + (config.strategy.mode === 'hybrid' ? ' (apply when the child inherited the parent route)' : '')
        + (config.strategy.mode === 'managed' ? ' (always apply the role route)' : '')
        + (config.strategy.mode === 'advisory' ? ' (never rewrite — report only)' : ''),
      '',
      directiveBlock,
      '',
      `Auto-delegation: ${config.strategy.autoDelegate === 'off'
        ? 'off — no delegation policy is added to the system prompt'
        : `${config.strategy.autoDelegate} — the top-level agent is prompted to ${config.strategy.autoDelegate === 'eager'
          ? 'orchestrate: nearly all substantive work goes to delegations'
          : 'plan and dispatch subagents for multi-step and independent work'}`}`,
      '',
      `Planning skills: ${config.strategy.planningSkills.length === 0
        ? '(disabled) — skills never change the top-level role'
        : `${config.strategy.planningSkills.join(', ')} — a top-level session that invoked one routes as `
          + 'planning for the rest of the session, like plan mode'}`,
      '',
      ...TURN_COMMANDS.map((command) => {
        const name = config.strategy[command.field];
        const owner = turnCommandOwners().get(name);
        return `${command.reportLabel} ${name === ''
          ? `(disabled) — strategy.${command.field} is empty`
          : `/${name} — ${command.mode
            ? `switches the session to the ${command.role} role: the message carrying it and every later message runs there until the mode is turned off (the composer mode chip or /${name} off; a hand-picked composer model is restored when the mode ends). `
            : `the turn carrying it runs on the ${command.role} role (one turn only; `
              + 'the next message without the gesture returns to the normal route, and a hand-picked composer model '
              + 'is restored afterwards). '}`
            + (commandRegistered(command) ? command.registeredNote
              : owner !== undefined && owner !== command
                ? `NOT registered under this name — strategy.${command.field} collides with the `
                  + `${owner.feature} command's name, which keeps /${name}; the token routes ${owner.role}.`
                : command.unregisteredNote)}`;
      }),
      '',
      `Autoplan skill: ${autoplanRegistered
        ? 'registered — `/autoplan` plans on the planning tier and implements on `main` '
          + 'without an approval gate'
        : 'not registered (no skills service in this composition, or skills/autoplan/SKILL.md '
          + 'is missing or invalid in this install)'}`,
      '',
      `Routing transport: ${selectionTransport()}`,
      '',
      allowListBlock(),
      '',
      visionBlock,
      '',
      'Delegation labels select the tier. The `description` you pass to a delegation',
      'becomes the child label, which the manager matches against (word-anchored):',
      `  vision   : ${config.strategy.visionKeywords.slice(0, 8).join(', ') || '(disabled)'}${config.strategy.visionKeywords.length > 8 ? ', …' : ''}`,
      `  planning : ${config.strategy.planningKeywords.slice(0, 8).join(', ') || '(disabled)'}${config.strategy.planningKeywords.length > 8 ? ', …' : ''}`,
      '  else     : execution',
      '',
      updateStatusLine(),
    ].join('\n');
  }

  function cheatSheet(context) {
    const summary = ROLE_NAMES
      .map((key) => {
        const models = effectiveModels(key);
        if (models.length === 0) return undefined;
        return `  ${key}: ${models.map((route) => `${route.provider}/${route.model}`).join(', ')}`;
      })
      .filter(Boolean);
    const pins = directiveSummary(context?.agent);
    if (summary.length === 0 && pins.length === 0) return '';
    const routing = config.strategy.mode === 'advisory'
      ? 'The manager is observing only (advisory), so labels classify but never rewrite a route.'
      : [
        'Label a delegation `description` with "plan:" for thinking work, "vision:" for image',
        'work, or leave it plain for execution; a leading prefix wins over keyword matches.',
        'Leave `provider` and `model` unset on those units so the role route applies.',
        'A direct user @model directive pins only the named role for the session, outranks a',
        'composer pick, and disables manager rotation/failover. Unspecified roles stay automatic.',
      ].join('\n');
    const planningGap = effectiveModels('planning').length === 0
      ? '\nThe planning tier has no models, so "plan:" labels keep the inherited route.'
      : '';
    const skillNote = config.strategy.planningSkills.length > 0 && effectiveModels('planning').length > 0
      ? '\nA top-level session that invoked '
        + `${config.strategy.planningSkills.join(' / ')} runs on the planning tier, like plan mode.`
      : '';
    const readImageNote = config.enabled && config.strategy.mode !== 'advisory'
      && config.strategy.readImageCommand !== '' && effectiveModels('vision').length > 0
      ? `\nThe user can type /${config.strategy.readImageCommand} to run one message (with images) on the vision `
        + 'tier for its whole turn; the next message without it returns to the normal route. Suggest it when '
        + 'the user wants an image read but the current model cannot see images.'
      : '';
    const quickTaskNote = config.enabled && config.strategy.mode !== 'advisory'
      && config.strategy.quickTaskCommand !== '' && effectiveModels('execution').length > 0
      ? `\nThe user can type /${config.strategy.quickTaskCommand} to switch the session to the execution `
        + 'tier — every message after it runs there until the mode is turned off (/'
        + `${config.strategy.quickTaskCommand} off, or the mode chip beside the plan chip). Suggest it while `
        + 'the conversation is all simple tasks or quick questions that do not need the main model.'
      : '';
    const hardTaskNote = config.enabled && config.strategy.mode !== 'advisory'
      && config.strategy.hardTaskCommand !== '' && effectiveModels('planning').length > 0
      ? `\nThe user can type /${config.strategy.hardTaskCommand} to switch the session to the planning tier `
        + '— every message after it runs on the most capable model until the mode is turned off (/'
        + `${config.strategy.hardTaskCommand} off, or the mode chip beside the plan chip). Suggest it when the `
        + 'whole request clearly deserves that model. It is a model choice, not plan mode: /plan stays the '
        + 'command that enters planning mode.'
      : '';
    return [
      '## Model manager',
      'Delegated work is routed by the label you give each delegation:',
      ...summary,
      routing,
      ...(pins.length === 0 ? [] : ['Active message directives:', ...pins.map((line) => `  ${line}`)]),
      `Call \`model_manager\` with action "report" to see which model each subagent actually used.${planningGap}${skillNote}${readImageNote}${quickTaskNote}${hardTaskNote}`,
    ].join('\n');
  }

  // -- wiring ---------------------------------------------------------------

  // ---- session-level usage by model ----------------------------------------
  //
  // The harness already attributes every completed Turn to the exact
  // provider/model that served it and shows that in the Turn's own usage dialog,
  // but nothing aggregates usage *by model* for a whole session: its
  // session-level projections accumulate four token buckets with no route split.
  // This unit fills that gap.
  //
  // It folds the DURABLE LOG rather than keeping a live counter, so the numbers
  // survive a restart and are byte-identical after fork, resume, and replay —
  // unlike the process-local state `model_manager report` reads.
  //
  // Only attempts carrying an exact usage sample are counted, and only those with
  // a provider/model on the committed message. A failed attempt that reported no
  // usage contributes nothing, which is the same refusal the per-Turn dialog
  // makes: never present a total that cannot be proven.
  const USAGE_PROJECTION_KEY = 'modelManagerUsage';
  const USAGE_BUCKETS = [
    'uncachedInputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'totalTokens',
  ];

  const countField = (value, label) => {
    if (value === undefined || value === null) return 0;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${label}: expected a non-negative safe integer, got ${String(value)}`);
    }
    return value;
  };

  const parseUsageRoute = (value, label) => {
    if (value === null || typeof value !== 'object') throw new Error(`${label}: expected an object`);
    const record = value;
    if (typeof record.provider !== 'string' || typeof record.model !== 'string') {
      throw new Error(`${label}: provider and model must be strings`);
    }
    const route = {
      provider: record.provider,
      model: record.model,
      requests: countField(record.requests, `${label}.requests`),
    };
    for (const bucket of USAGE_BUCKETS) route[bucket] = countField(record[bucket], `${label}.${bucket}`);
    return route;
  };

  /**
   * cordis calls only `.parse()` on `stateSchema` and `viewSchema`, so a
   * hand-written canonicalizer satisfies the contract and this package keeps no
   * `zod` dependency of its own. Rebuilding each route is the point: nothing
   * that is not a proven count can reach the wire.
   */
  const usageProjectionSchema = {
    parse: (value) => {
      if (value === null || typeof value !== 'object' || !Array.isArray(value.routes)) {
        throw new Error(`${USAGE_PROJECTION_KEY}: expected { routes: [] }`);
      }
      return { routes: value.routes.map((route, index) => parseUsageRoute(route, `routes[${index}]`)) };
    },
  };

  const usageSampleOf = (event) => {
    if (event.type === 'assistant/message' && event.data.usage !== undefined) return event.data.usage;
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined;
    const stream = event.data.stream;
    if (!Array.isArray(stream)) return undefined;
    for (let index = stream.length - 1; index >= 0; index -= 1) {
      const frame = stream[index];
      if (frame !== null && typeof frame === 'object' && frame.type === 'usage' && frame.usage !== null && typeof frame.usage === 'object') {
        return frame.usage;
      }
    }
    return undefined;
  };

  const routeOfMessage = (message) => {
    const source = message === null || typeof message !== 'object' ? undefined : message.source;
    if (source === null || typeof source !== 'object') return undefined;
    const { provider, model } = source;
    if (typeof provider !== 'string' || provider.length === 0) return undefined;
    if (typeof model !== 'string' || model.length === 0) return undefined;
    return { provider, model };
  };

  const usageProjectionDefinition = {
    key: USAGE_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: usageProjectionSchema,
    init: () => ({ routes: [] }),
    apply: (state, event) => {
      if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state;
      const sample = usageSampleOf(event);
      if (sample === undefined) return state;
      // `assistant/attempt` carries no message, so its route is unknown here;
      // counting it under a guessed model would corrupt the split.
      const route = event.type === 'assistant/message' ? routeOfMessage(event.data.message) : undefined;
      if (route === undefined) return state;
      const key = `${route.provider}\u0000${route.model}`;
      const index = state.routes.findIndex((entry) => entry.provider === route.provider && entry.model === route.model);
      const previous = index < 0
        ? { ...route, requests: 0, uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 }
        : state.routes[index];
      let next;
      try {
        next = parseUsageRoute({
          ...previous,
          requests: previous.requests + 1,
          uncachedInputTokens: previous.uncachedInputTokens + countField(sample.inputTokens, 'usage.inputTokens'),
          outputTokens: previous.outputTokens + countField(sample.outputTokens, 'usage.outputTokens'),
          cacheReadTokens: previous.cacheReadTokens + countField(sample.cacheReadTokens, 'usage.cacheReadTokens'),
          cacheWriteTokens: previous.cacheWriteTokens + countField(sample.cacheWriteTokens, 'usage.cacheWriteTokens'),
          totalTokens: previous.totalTokens + countField(sample.totalTokens, 'usage.totalTokens'),
        }, `route ${key}`);
      } catch (error) {
        // An unusable sample must never abort the fold: the log is authoritative
        // and every later event still has to be applied.
        log('warn', `usage sample skipped: ${error?.message ?? error}`);
        return state;
      }
      const routes = index < 0
        ? [...state.routes, next]
        : state.routes.map((entry, position) => (position === index ? next : entry));
      return { routes };
    },
    // Returning the state itself keeps the view reference stable whenever the
    // fold produced no change, which is what suppresses a publication.
    wire: { viewSchema: usageProjectionSchema, view: (state) => state },
  };

  /**
   * Raw message-authored model pins, folded from the durable session log.
   * Resolution stays outside the fold because provider discovery is async and
   * may change after restart. The live claim-time map covers the not-yet-
   * committed message; this projection covers restart, resume and fork replay.
   */
  const directiveProjectionSchema = { parse: normalizeDirectiveState };
  const directiveProjectionDefinition = {
    key: DIRECTIVE_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: directiveProjectionSchema,
    init: (header, inheritedEventCount) => ({
      pins: {},
      topLevel: header?.origin !== 'subagent',
      inherited: Number.isSafeInteger(inheritedEventCount) && inheritedEventCount > 0 ? inheritedEventCount : 0,
    }),
    apply: (state, event) => {
      const inherited = state.inherited > 0;
      const base = inherited ? { ...state, inherited: state.inherited - 1 } : state;
      if (event.type !== 'user/message' || (!state.topLevel && !inherited)) return base;
      return applyDirectivePatches(base, modelDirectivesInMessages([event.data]));
    },
  };

  /**
   * Whether this Session ever recorded an *explicit* model selection.
   *
   * The model selection API (`AgentModel.select`, wired through the
   * `/model` command in dsh-api-session-controller) appends a durable
   * `model/selection` event (dsh-agent `model-selection.ts` as of 0.2.2-rc.5;
   * older builds appended it in dsh-api-session-controller), and that is the
   * only append site in the install, so the event is proof that a person chose
   * this session's model — through the composer seat or `/model`. A session
   * that never got one runs on the deployment default, and *that* is the route
   * `main` exists to replace.
   *
   * The host's own `modelSelection` projection cannot answer this question: its
   * `lastUsed` is filled from `request/header`, so a default-written request
   * populates it too, and `pending` is cleared the moment a request consumes it.
   * One is default-polluted, the other transient; only the event's presence is
   * both durable and unambiguous.
   */
  const SELECTION_PROJECTION_KEY = 'modelManagerSelection';
  const selectionProjectionSchema = {
    parse: (value) => {
      if (value === null || typeof value !== 'object') throw new Error('expected an object');
      if (typeof value.explicit !== 'boolean') throw new Error('explicit: expected a boolean');
      return { explicit: value.explicit };
    },
  };
  const selectionProjectionDefinition = {
    key: SELECTION_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: selectionProjectionSchema,
    init: () => ({ explicit: false }),
    apply: (state, event) => {
      // Monotone: an explicit selection cannot be taken back, and a fold that
      // changed nothing must return the same reference to suppress publication.
      if (event.type !== 'model/selection' || state.explicit === true) return state;
      return { explicit: true };
    },
    wire: { viewSchema: selectionProjectionSchema, view: (state) => state },
  };

  /**
   * Skills invoked anywhere in one session, folded from the durable log.
   *
   * The projection is the durable half of the planning-skill trigger: the live
   * pre-step map only covers this process, while this fold survives restart,
   * resume and fork. It records every skill name (not just the configured
   * planning ones), because membership is decided against the LIVE config at
   * request time — adding a skill to `strategy.planningSkills` must apply to a
   * session that invoked it earlier in the same process, and `[]` must switch
   * the trigger off immediately.
   *
   * Only the append-only log feeds it (compaction shadows surface nodes but
   * never deletes events), and a fold that adds nothing returns the same state
   * reference so the projection layer does not republish.
   */
  const PLANNING_SKILL_PROJECTION_KEY = 'modelManagerPlanningSkill';
  const planningSkillProjectionSchema = {
    parse: (value) => {
      if (value === null || typeof value !== 'object') throw new Error('expected an object');
      if (!Array.isArray(value.skills)) throw new Error('skills: expected an array');
      const skills = [];
      for (const item of value.skills) {
        if (typeof item !== 'string') throw new Error('skills: expected strings');
        const name = item.trim().toLowerCase();
        if (!SKILL_NAME.test(name)) throw new Error(`skills: invalid skill name "${item}"`);
        if (!skills.includes(name) && skills.length < SKILL_NAME_LIMIT) skills.push(name);
      }
      return { skills };
    },
  };
  const planningSkillProjectionDefinition = {
    key: PLANNING_SKILL_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: planningSkillProjectionSchema,
    init: () => ({ skills: [] }),
    apply: (state, event) => {
      let added;
      for (const name of skillNamesOfEvent(event)) {
        const normalized = typeof name === 'string' ? name.trim().toLowerCase() : '';
        if (normalized === '' || !SKILL_NAME.test(normalized)) continue;
        if (state.skills.includes(normalized)) continue;
        if (added !== undefined && added.includes(normalized)) continue;
        if (state.skills.length + (added?.length ?? 0) >= SKILL_NAME_LIMIT) break;
        (added ??= []).push(normalized);
      }
      if (added === undefined) return state;
      return { skills: [...state.skills, ...added] };
    },
  };

  /**
   * The durable quick/hard mode fold (0.10.0). One `model-manager/mode`
   * event is appended per change, `data.mode` being `'quick' | 'hard' | null`;
   * the folded state is the LAST mode seen, so a restart, resume or fork reads
   * the session's current mode back exactly as the composer button does.
   *
   * Only the append-only log feeds it, and an event that changes nothing
   * returns the same state reference so the projection layer does not
   * republish.
   */
  const MODE_PROJECTION_KEY = 'modelManagerMode';
  const modeProjectionSchema = {
    parse: (value) => {
      if (value === null || typeof value !== 'object') throw new Error('expected an object');
      if (value.mode === undefined || value.mode === null) return { mode: null };
      if (value.mode !== 'quick' && value.mode !== 'hard') {
        throw new Error(`mode: expected quick, hard or null, got "${value.mode}"`);
      }
      return { mode: value.mode };
    },
  };
  const modeProjectionDefinition = {
    key: MODE_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: modeProjectionSchema,
    init: () => ({ mode: null }),
    apply: (state, event) => {
      if (event?.type !== 'model-manager/mode') return state;
      const raw = event?.data?.mode;
      const mode = raw === 'quick' || raw === 'hard' ? raw : null;
      return state.mode === mode ? state : { mode };
    },
    // The composer chip reads this over the Session control stream, and that
    // stream serves ONLY projections that declare a wire view: `snapshot()`
    // and the incremental emit path both skip registrations without one. An
    // unwired fold is host-private, which is exactly what made the chip read
    // "normal" forever while a mode was latched.
    wire: { viewSchema: modeProjectionSchema, view: (state) => state },
  };

  /** The projection registry, captured when this composition provides one. */
  let projections;

  /**
   * Whether the user explicitly chose this agent's session model.
   *
   * Never throws. Answers `false` when no registry is reachable, which keeps the
   * previous behaviour — `main` rewrites the route — instead of quietly turning
   * the manager off; the missing registration is logged at apply time.
   */
  function selectionWasExplicit(agent) {
    // On DSH 0.2.x a selection is a durable `model/selection` event regardless
    // of who wrote it, so the durable fold alone cannot tell a composer pick
    // from a route the manager itself selected. Ownership lives in
    // `managerSelected`: a route the manager does not own and that differs from
    // the agent's creation route is a hand-picked one.
    const model = selectionModelOf(agent);
    if (model !== undefined) {
      return selectionIsForeign(agent, probe(() => model.current()));
    }
    if (projections === undefined || typeof projections.stateOf !== 'function') return false;
    const state = probe(() => projections.stateOf(agent.session, SELECTION_PROJECTION_KEY));
    return state?.explicit === true;
  }

  /**
   * The turn command handler (`/readimage`, `/quicktask`, `/hardtask`): switch
   * and/or forward, don't answer.
   *
   * The harness's ordinary prompt path refuses images while the selected model
   * declares text-only input (`MODEL_DOES_NOT_SUPPORT_IMAGES` in
   * dsh-api-session-controller), and it does so BEFORE any routing hook runs —
   * so a gesture scan alone could never see an image message on a text-only
   * main tier. The command path admits attachments without that gate; this
   * handler rebuilds the original line (token included, so the claim-boundary
   * gesture scan sees it) plus the admitted image/file blocks as an
   * ordinary user message and queues it with `agent.followup()`. The message
   * shape mirrors dsh-llm's `createUserMessage` — role, fresh UUID identity,
   * `source.kind: 'user'` — without importing a harness package, which a
   * profile-installed plugin cannot resolve. Routing then happens at the claim
   * boundary exactly as it does for any typed message.
   *
   * The mode commands (0.10.0) read a tiny grammar: `off` exits the mode and
   * forwards nothing; a bare invocation switches the mode without sending a
   * message; anything else switches AND forwards. `off` works even with the
   * manager disabled or the role empty — there is nothing left to route, but
   * the switch itself must still register (the composer button depends on it).
   *
   * `/quicktask` declares no attachment support, so the executor refuses an
   * invocation carrying attachments before this handler can ever see them;
   * the forwarding below stays generic (and defensive) regardless.
   */
  function turnCommandHandler(invocation, command) {
    try {
      const name = config.strategy[command.field];
      const agent = invocation?.agent;
      if (agent === undefined || typeof agent.followup !== 'function') {
        return { kind: 'error', text: `/${name}: this composition exposes no agent inbox to forward the message to` };
      }
      const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput : '';
      const attachments = Array.isArray(invocation?.attachments) ? invocation.attachments : [];
      // Mode exit is unconditional: a disabled or empty manager still honors
      // `off`, because "the mode cannot route" and "the mode is on" are
      // different facts, and the button toggles the second.
      if (command.mode === true && rawInput.trim().toLowerCase() === 'off') {
        dropMode(agent);
        return { kind: 'success' };
      }
      if (!config.enabled) {
        return { kind: 'error', text: `/${name}: the model manager is disabled, so the ${command.role} route cannot be selected` };
      }
      if (config.strategy.mode === 'advisory') {
        return { kind: 'error', text: `/${name}: the manager is advisory (observe-only), so it cannot switch this message to the ${command.role} model` };
      }
      if (effectiveModels(command.role).length === 0) {
        return { kind: 'error', text: `/${name}: no ${command.role} model is configured — ${command.configureHint}` };
      }
      // Defensive, mirroring the registration: a non-declaring command never
      // legitimately receives attachments (the executor refuses the invocation
      // before dispatch), and a quick turn must not land an image on an
      // execution model that cannot read it.
      if (!command.attachments && attachments.length > 0) {
        return { kind: 'error', text: `/${name}: this command is text only — images belong to the read-image command` };
      }
      if (rawInput.trim() === '' && attachments.length === 0) {
        // A mode command latches bare: switching the model tier IS the whole
        // request, and the composer button's cycle depends on it answering
        // without a message.
        if (command.mode === true) {
          latchMode(agent, command, undefined);
          return { kind: 'success' };
        }
        return { kind: 'error', text: `usage: /${name} <${command.usageHint}> — ${command.attachments ? 'attach the image(s) to read; ' : ''}the message runs on the ${command.role} model for one turn` };
      }
      if (invocation?.signal?.aborted === true) {
        return { kind: 'error', text: `/${name}: cancelled before the message was forwarded` };
      }
      if (command.mode === true) latchMode(agent, command, undefined);
      const line = `/${name}${rawInput}`;
      agent.followup(Object.freeze({
        role: 'user',
        id: randomUUID(),
        source: Object.freeze({ kind: 'user' }),
        content: Object.freeze([Object.freeze({ type: 'text', text: line }), ...attachments]),
      }));
      return { kind: 'success' };
    } catch (error) {
      return { kind: 'error', text: `/${config.strategy[command.field]}: ${error?.message ?? error}` };
    }
  }

  /**
   * Register (or re-register) every one-turn command under its live config
   * name. Idempotent while a name is unchanged; a rename disposes the old
   * registration first. Every failure degrades to a warning — a composition
   * without the commands service simply keeps the plain-text gesture routing.
   *
   * The registry itself does NOT refuse a duplicate name (a later
   * registration shadows the earlier one), so a config pointing two commands
   * at one name is resolved here instead, first-wins in `TURN_COMMANDS`
   * order: the losing command is skipped with a warning, and the gesture scan
   * (which walks the same order) stays consistent with what is registered.
   */
  function armTurnCommands() {
    if (commandsService === undefined || typeof commandsService.register !== 'function') return;
    const owner = turnCommandOwners();
    for (const command of TURN_COMMANDS) {
      const name = config.strategy[command.field];
      const registered = commandRegistrations.get(command.key);
      if (registered?.name === name && owner.get(name) === command) continue;
      if (registered !== undefined) {
        try { registered.dispose(); } catch { /* a failed dispose must not block the re-arm */ }
        commandRegistrations.delete(command.key);
      }
      if (name === '') continue;
      if (owner.get(name) !== command) {
        // Warn once per colliding name, not once per volatile save: an
        // unchanged config re-arms identically and must stay quiet.
        if (commandCollisionWarned.get(command.key) !== name) {
          commandCollisionWarned.set(command.key, name);
          log('warn', `/${name} already names the ${owner.get(name).feature} command, so the ${command.feature} `
            + `command is not registered — give strategy.${command.field} a name of its own`);
        }
        continue;
      }
      commandCollisionWarned.delete(command.key);
      try {
        const dispose = commandsService.register({
          name,
          description: command.description,
          input: { hint: command.hint, ...(command.attachments ? { attachments: true } : {}) },
          handler: (invocation) => turnCommandHandler(invocation, command),
        });
        commandRegistrations.set(command.key, { name, dispose: typeof dispose === 'function' ? dispose : () => {} });
        log('info', `registered the /${name} command — ${command.mode
          ? `switches the session to the ${command.role} role until the mode is turned off`
          : `one turn on the ${command.role} role`}`
          + `${command.attachments ? ', with attachment support' : ''}`);
      } catch (error) {
        log('warn', `/${name} command not registered: ${error?.message ?? error}`);
      }
    }
  }

  /** Clear only this session's failover cursor and pending continuation episode. */
  function resetFailoverForSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    const prefix = `${sessionId}::`;
    for (const key of [...failover.keys()]) {
      if (key.startsWith(prefix)) failover.delete(key);
    }
    // Invalidate even an idle callback already queued for this session.
    const episode = failoverContinuations.get(sessionId);
    if (episode !== undefined) episode.reset = true;
    failoverContinuations.delete(sessionId);
    autoContinueSpent.delete(sessionId);
    stepSwitches.delete(sessionId);
    log('info', `reset failover state for ${shortId(sessionId)}`);
    return true;
  }

  function resetDmmCommandHandler(invocation) {
    const sessionId = invocation?.agent?.id;
    if (!resetFailoverForSession(sessionId)) {
      return { kind: 'error', text: '/reset-dmm: this composition exposes no session to reset' };
    }
    return { kind: 'success' };
  }

  function armResetDmmCommand() {
    if (commandsService === undefined || typeof commandsService.register !== 'function') return;
    if (commandRegistrations.has('resetDmm')) return;
    try {
      const dispose = commandsService.register({
        name: 'reset-dmm',
        description: 'Reset this session’s model-manager failover state so the next request tries preferred models again.',
        input: { hint: 'no arguments' },
        handler: resetDmmCommandHandler,
      });
      commandRegistrations.set('resetDmm', { name: 'reset-dmm', dispose: typeof dispose === 'function' ? dispose : () => {} });
      log('info', 'registered the /reset-dmm command — resets failover state for the invoking session');
    } catch (error) {
      log('warn', `/reset-dmm command not registered: ${error?.message ?? error}`);
    }
  }

  function attach() {
    // Prewarm bare-model ownership before the first composer message. The claim
    // hook itself stays synchronous because DSH fixes the route immediately
    // after it returns.
    void refreshModelCatalog();
    ctx.on('llm/adapters-updated', () => { void refreshModelCatalog(true); });
    ctx.on('llm/models-updated', () => { void refreshModelCatalog(true); });
    ctx.on('agent/request', onAgentRequest);
    ctx.on('agent/request-error', onRequestError);
    // After a DSH 0.2.x failover the failed step cannot retry on the newly
    // selected route; continue the task from the idle boundary instead.
    ctx.on('agent/status', onAgentStatus);
    // A success or a fresh human prompt resets the automatic-continuation budget.
    ctx.on('session/event', onSessionEvent);
    // Prepend so `next()` returns the decision WITH the harness's own skill
    // injections; a normally-registered listener would run inside tool-skill's
    // hook and never see them. The listener is observe-only and returns the
    // decision untouched.
    ctx.on('agent/pre-step', onPreStep, { prepend: true });

    // Drop per-session failover state when its agent goes away, so a long-lived
    // process does not accumulate entries for sessions that can no longer run.
    // The cursors are keyed `${id}::${role}`, so every role's cursor goes too.
    ctx.on('agent/disposed', (payload) => {
      const id = payload?.agent?.id ?? (typeof payload === 'string' ? payload : payload?.id);
      if (typeof id !== 'string') return;
      failover.delete(id);
      const prefix = `${id}::`;
      for (const key of [...failover.keys()]) {
        if (key.startsWith(prefix)) failover.delete(key);
      }
      stepSwitches.delete(id);
      failoverContinuations.delete(id);
      autoContinueSpent.delete(id);
      liveSkills.delete(id);
      topTriggers.delete(id);
      managerSelected.delete(id);
      liveDirectivePatches.delete(id);
      inheritedDirectiveFallbacks.delete(id);
      const directivePrefix = `${id}::`;
      for (const key of [...directiveWarnings.keys()]) {
        if (key.startsWith(directivePrefix)) directiveWarnings.delete(key);
      }
      commandTurns.delete(id);
      sessionModes.delete(id);
      modeEventQueue.delete(id);
    });

    // Claim-boundary selection (DSH 0.2.x): the loop claims a step's input and
    // only then reads `agent.model.current()`, and the claim notifications are
    // emitted outside any session append — the one moment a role change can
    // reach the request that is about to run.
    ctx.on('agent/inbox/claimed', onInboxClaimed);

    // Resolve a newly published child's label immediately, and targeted rather
    // than by sweeping every live agent.
    ctx.on('subagent/start', (info) => {
      const childId = info?.id;
      if (childId === undefined) return;
      // DSH 0.2.1-rc.3+ runInfo names the parent directly; findParent covers
      // older hosts through the child's header or the ownership registry.
      const parent = parentAgentOfRunInfo(ctx, info) ?? findParent(ctx, childId);
      if (parent !== undefined) {
        // Capture before the asynchronous label lookup and before the parent's
        // disposal can erase its live patches. Later reads refresh this fallback.
        inheritedDirectiveFallbacks.set(childId, directiveStateFor(parent));
      }
      void lookupChild(childId).then(() => {
        // DSH 0.2.x: the child's route has to be selected before its first
        // step is prepared, and the label only exists behind that async
        // listing. If this loses the race, the pre-step hook corrects the
        // route from the child's second step.
        const agent = agentForSession({ id: childId });
        const facts = catalog.get(childId);
        if (agent !== undefined && facts !== undefined) {
          applySelection(agent, classifySubagent(facts.label), undefined, facts.label, true);
        }
      }).catch(() => {});
    });

    // A volatile-only Settings edit is committed in place: the loader returns
    // before re-running `apply`, so the config must be re-read here. Without
    // this the page would save and display the new value while routing kept the
    // boot-time one until restart. DSH's own volatile plugins do the same.
    ctx.on('loader/volatile-update', () => {
      try {
        const previousUpdate = config.update;
        const next = readConfig(rawConfig);
        config = {
          enabled: next.enabled,
          pick: next.pick,
          roles: next.roles,
          strategy: next.strategy,
          update: next.update,
          warnings: next.warnings,
        };
        visionMatch = keywordMatcher(config.strategy.visionKeywords);
        planningMatch = keywordMatcher(config.strategy.planningKeywords);
        void refreshModelCatalog(true);
        // A renamed (or disabled) one-turn command takes effect on the save:
        // the gesture scan already reads the live config, and this re-arms the
        // harness command registrations under the new names.
        armTurnCommands();
        armResetDmmCommand();
        for (const warning of config.warnings) log('warn', warning);
        // The delegation policy and the update schedule both read the live
        // config through this closure, so they follow a save with no restart.
        scheduleUpdateChecks();
        const updateChanged = JSON.stringify(previousUpdate) !== JSON.stringify(config.update);
        if (updateChanged) void checkForUpdate().catch(() => {});
        log('info', `settings reloaded — mode ${config.strategy.mode}, pick ${config.pick}, autoDelegate ${config.strategy.autoDelegate}, `
          + `planningSkills ${config.strategy.planningSkills.join('|') || '-'}, `
          + `readImage ${config.strategy.readImageCommand || '-'}, `
          + `quickTask ${config.strategy.quickTaskCommand || '-'}, `
          + `hardTask ${config.strategy.hardTaskCommand || '-'}; `
          + ROLE_NAMES
            .map((key) => `${key}=${config.roles[key].models.length === 0 ? '-' : config.roles[key].models.map((r) => `${r.provider}/${r.model}`).join('|')}`)
            .join(' '));
      } catch (error) {
        log('warn', `could not reload settings; routing keeps the previous config: ${error?.message ?? error}`);
      }
    });

    if (typeof ctx.inject === 'function') {
      ctx.inject(['tools'], (scoped) => {
        // Captured for the delegation-policy section, which asks this service
        // which delegation tools an assembly's scope actually exposes.
        toolsService = scoped.tools;
        try {
          scoped.tools.register({
            name: 'model_manager',
            description: 'Inspect and explain the role-based model routing configured for this harness. '
              + 'action "report": a Top-level agents section naming which model served each '
              + 'conversation, its session-persistent @model role pins, which planning skill '
              + '(if any) put a session on the planning tier, and whether the last turn carried '
              + 'a one-turn command (/readimage, /quicktask, /hardtask), then one row per subagent with its '
              + 'label, role, reason, live status and '
              + 'totals. action "routes": the four role assignments '
              + '(including the vision->execution fallback), the shared selection strategy (first or round-robin), '
              + 'the active distribution mode, session @model directives, the auto-delegation level, '
              + 'the planning-skill trigger, '
              + 'the one-turn commands (/readimage on the vision role, /quicktask on the execution role, /hardtask on the planning role), '
              + 'the update-check status, '
              + 'and whether each '
              + 'route is dispatchable by the delegation tool, with the YAML to add any that are not. '
              + 'action "usage": request and subagent counts by role and model across the whole process. '
              + 'action "client": whether the Host composed this plugin\'s Web client half into the browser '
              + 'boot graph, the route serving its bundle, and the current graph revision — use it when the '
              + 'configuration card does not appear in the Web UI. '
              + 'action "update": force a fresh update check against the package registry and return the '
              + 'installed version, the latest published version, and the exact upgrade command to run '
              + 'when a newer release exists — use it whenever the report or routes output says an update '
              + 'is available, and tell the user. '
              + 'action "check": whether a provider/model route is registered, advertised, and which '
              + 'input modalities its config declares, and with probe ("text", "image" or "both") '
              + 'whether a tiny one-token generation — and, for image, one 1×1 PNG attachment — '
              + 'actually reaches the route. Read-only; it never changes routing.',
            parameters: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['report', 'routes', 'usage', 'client', 'update', 'check'],
                  description: 'What to return. Defaults to "report".',
                },
                provider: {
                  type: 'string',
                  description: 'Provider route key to check, e.g. pkucorpus.',
                },
                model: {
                  type: 'string',
                  description: 'Exact model id to check.',
                },
                probe: {
                  type: 'string',
                  enum: ['none', 'text', 'image', 'both'],
                  description: 'Which real probes to run; each costs at most one token (an image probe also runs the text ping as its baseline). Defaults to "none".',
                },
                live: {
                  type: 'boolean',
                  description: 'DEPRECATED — same as probe: "text". Also send a tiny one-token generation to verify the route responds.',
                },
              },
              additionalProperties: false,
            },
            output: {
              schema: { type: 'string' },
              render: (_args, result) => [{ type: 'text', text: String(result) }],
            },
            async execute(args) {
              const action = args?.action ?? 'report';
              if (action === 'routes') return routes();
              if (action === 'client') return clientStatus();
              if (action === 'update') return updateAction();
              if (action === 'check') return checkAction(args);
              if (action === 'usage') {
                await refreshCatalog();
                const totals = new Map();
                for (const [, seen] of usage) {
                  const key = `${seen.role ?? '?'}  ${seen.provider}/${seen.model}`;
                  const entry = totals.get(key) ?? { requests: 0, subagents: 0 };
                  entry.requests += seen.requests ?? 1;
                  if (seen.isSubagent) entry.subagents += 1;
                  totals.set(key, entry);
                }
                if (totals.size === 0) return 'No model usage recorded yet.\n\n' + roleTable();
                const lines = [
                  'Requests by role/model (whole process, including top-level turns)',
                  '',
                ];
                for (const [key, entry] of [...totals].sort()) {
                  lines.push(`  ${String(entry.requests).padStart(4)} req  ${String(entry.subagents).padStart(3)} subagent(s)  ${key}`);
                }
                return lines.join('\n');
              }
              return report();
            },
          });
        } catch (error) {
          log('warn', `model_manager tool not registered: ${error?.message ?? error}`);
        }
      });

      // Optional service: a profile without the projection subsystem simply
      // gets no per-session model usage surface, instead of a throwing plugin.
      ctx.inject(['sessionProjections'], (scoped) => {
        try {
          const registry = scoped.sessionProjections;
          if (registry === undefined || typeof registry.register !== 'function') {
            log('warn', 'sessionProjections is present but exposes no register(); per-session model usage is unavailable');
            return;
          }
          registry.register(usageProjectionDefinition);
          registry.register(selectionProjectionDefinition);
          registry.register(planningSkillProjectionDefinition);
          registry.register(directiveProjectionDefinition);
          registry.register(modeProjectionDefinition);
          projections = registry;
          log('info', `registered the ${USAGE_PROJECTION_KEY}, ${SELECTION_PROJECTION_KEY}, `
            + `${PLANNING_SKILL_PROJECTION_KEY}, ${DIRECTIVE_PROJECTION_KEY} and ${MODE_PROJECTION_KEY} session projections`);
        } catch (error) {
          log('warn', `could not register the usage projection: ${error?.message ?? error}`);
        }
      });

      ctx.inject(['systemPrompt'], (scoped) => {
        try {
          const register = () => {
            const disposers = [];
            try {
              disposers.push(scoped.systemPrompt.section({
                name: 'model-manager',
                order: 60,
                text: (context) => cheatSheet(context),
              }));
              // The delegation policy: rendered per assembly, only for the
              // top-level orchestrator, and only while it actually has the
              // delegation tools — see delegationPolicy().
              disposers.push(scoped.systemPrompt.section({
                name: 'model-manager:delegation',
                order: DELEGATION_SECTION_ORDER,
                text: (context) => delegationPolicy(context),
              }));
            } catch (error) {
              for (const dispose of disposers) {
                try {
                  dispose();
                } catch {
                  /* a failed partial registration must not leak the rest */
                }
              }
              throw error;
            }
            return () => {
              for (const dispose of disposers) {
                try {
                  dispose();
                } catch {
                  /* disposal is best-effort */
                }
              }
            };
          };
          if (typeof scoped.effect === 'function') scoped.effect(register);
          else register();
        } catch (error) {
          log('warn', `system prompt section not registered: ${error?.message ?? error}`);
        }
      });

      // The bundled `/autoplan` skill. Registration is a workflow concern, not
      // routing: it is deliberately independent of `config.enabled`, because a
      // manager that is observing only still ships the plan-then-implement
      // gesture, it simply stops moving the planning fork onto another model.
      // A composition without the skills service never runs this callback at
      // all, and every failure inside degrades to a warning.
      ctx.inject(['skills'], (scoped) => {
        try {
          const skills = scoped?.skills;
          if (skills === undefined || typeof skills.register !== 'function') {
            log('warn', 'the skills service is present but exposes no register(); /autoplan is unavailable');
            return;
          }
          const register = () => {
            const definition = autoplanSkillDefinition();
            if (definition === undefined) {
              log('warn', '/autoplan skill not registered: skills/autoplan/SKILL.md is missing or invalid');
              return () => {};
            }
            const dispose = skills.register(definition);
            autoplanRegistered = true;
            log('info', `registered the /autoplan skill — ${definition.description}`);
            return typeof dispose === 'function' ? dispose : () => {};
          };
          if (typeof scoped.effect === 'function') scoped.effect(register);
          else register();
        } catch (error) {
          autoplanRegistered = false;
          log('warn', `/autoplan skill not registered: ${error?.message ?? error}`);
        }
      });

      // The one-turn commands (`/readimage` since 0.7.0, `/quicktask` since
      // 0.7.1, `/hardtask` since 0.9.0). Like /autoplan these are workflow gestures the plugin ships,
      // but unlike a skill /readimage must accept image attachments: the
      // command path is the only admission seam that lets images through while
      // a text-only model is selected (/quicktask declares none, so the
      // executor refuses attachments for it before dispatch). Registration
      // follows the live config names; a volatile save re-arms them below.
      ctx.inject(['commands'], (scoped) => {
        try {
          commandsService = scoped?.commands;
          if (commandsService === undefined || typeof commandsService.register !== 'function') {
            log('warn', 'the commands service is present but exposes no register(); the one-turn commands are unavailable');
            return;
          }
          if (typeof scoped.effect === 'function') {
            scoped.effect(() => {
              armTurnCommands();
              armResetDmmCommand();
              return () => {
                for (const [, entry] of commandRegistrations) {
                  try { entry.dispose(); } catch { /* disposal is best-effort */ }
                }
                commandRegistrations.clear();
              };
            });
          } else {
            armTurnCommands();
            armResetDmmCommand();
          }
        } catch (error) {
          log('warn', `one-turn command not registered: ${error?.message ?? error}`);
        }
      });
    }

    // The Model check route (0.8.0). Optional on purpose: a headless
    // composition has no `webServer` and must keep working (the tool action
    // "check" still serves it), so the service is PROBED rather than injected —
    // `ctx.inject(['webServer'])` would hard-require it in every profile.
    //
    // The loader mounts rows concurrently, so the probe at apply time can miss
    // a service that is about to exist. Cordis announces readiness on
    // `internal/service`; the `checkRouteDetached` flag makes the retry safe
    // (a second registration of the same (kind, path) throws, and that throw is
    // warned once rather than repeated on every event).
    let checkRouteDetached = false;
    /** The detach returned by `webServer.register`, kept for disposal. */
    let disposeCheckRoute;
    const armCheckRoute = () => {
      if (checkRouteDetached) return;
      const ws = probe(() => ctx.get('webServer'));
      if (ws === undefined || typeof ws.register !== 'function') return;
      try {
        disposeCheckRoute = ws.register({
          kind: 'exact',
          path: CHECK_ROUTE_PATH,
          // Never awaited here: the route handler owns its own error boundary,
          // and a rejected promise must not escape the wiring.
          handler: (req, res) => { void handleCheckRequest(req, res); },
        });
        checkRouteDetached = true;
        log('info', `model check route served at POST ${CHECK_ROUTE_PATH}`);
        // Keep the detach reachable for disposal; ctx.effect when the host
        // provides it, so a profile that unloads the plugin releases the route.
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            try {
              if (typeof disposeCheckRoute === 'function') disposeCheckRoute();
            } catch {
              /* disposal is best effort */
            }
          }, 'model-manager: check route');
        }
      } catch (error) {
        log('warn', `check route not registered: ${error?.message ?? error}`);
      }
    };
    armCheckRoute();
    ctx.on('internal/service', (name) => {
      if (name === 'webServer') armCheckRoute();
    });

    // Boot diagnostic: tell the operator about role routes the delegation tool
    // would refuse, before they hit the error mid-task.
    const selection = readAllowList(ctx);
    if (selection.error !== undefined) {
      log('warn', `subagent model-selection settings refused to report its routes: ${selection.error}`);
    } else if (selection.unavailable !== true && selection.enabled) {
      const allowed = new Set(selection.allowed.map(routeKey));
      const missing = [];
      const seen = new Set();
      for (const key of ROLE_NAMES) {
        for (const route of effectiveModels(key)) {
          const id = routeKey(route);
          if (allowed.has(id) || seen.has(id)) continue;
          seen.add(id);
          missing.push(`${route.provider}/${route.model} (needed by ${key})`);
        }
      }
      if (missing.length > 0) {
        log('warn', `${missing.length} role route(s) are not in the subagent allow-list: ${missing.join('; ')}. `
          + 'Role routing still works for inherited delegations (the harness gates only explicit '
          + 'model-facing choices), but an agent naming one of these explicitly will be refused and '
          + 'it will not appear in list_subagent_models. Run the model_manager tool with action '
          + '"routes" for the exact snippet to add.');
      }
    }

    // The vision role only helps if its models actually declare image input.
    void (async () => {
      const vision = await visionReport();
      const broken = vision.rows.filter((row) => row.verdict === 'no-images');
      if (broken.length > 0) {
        log('warn', `vision role route(s) declare no image input and image work routed to them will fail: `
          + `${broken.map((row) => row.label).join(', ')}. Point roles.vision.models at an image-capable model.`);
      }
    })().catch(() => {});

    // Automatic update checks: the first run is delayed past the boot path,
    // and every failure path inside degrades to a logged diagnostic.
    scheduleUpdateChecks();
  }

  return {
    attach,
    classifySubagent,
    classifyAndRoute: routeCandidate,
    roleTable,
    routes,
    report,
    delegationPolicy,
    checkForUpdate,
    updateStatusLine,
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Activate the model manager.
 *
 * A throw here would fail the loader entry and therefore startup, so the whole
 * body is guarded: any failure disables routing and logs, never propagates.
 */
export function apply(ctx, rawConfig) {
  const log = makeLogger(ctx);
  try {
    const config = readConfig(rawConfig);
    for (const warning of config.warnings) log('warn', warning);
    const engine = createEngine(config, ctx, log, rawConfig);
    engine.attach();
    log('info', `active — mode ${config.strategy.mode}, pick ${config.pick}, autoDelegate ${config.strategy.autoDelegate}; `
      + ROLE_NAMES
        .map((key) => `${key}=${config.roles[key].models.length === 0 ? '-' : config.roles[key].models.map((r) => `${r.provider}/${r.model}`).join('|')}`)
        .join(' ')
      + (config.update.enabled
        ? `; update check every ${config.update.intervalHours === 0
          ? 'boot (interval disabled)'
          : `${config.update.intervalHours}h against ${config.update.registry}`}`
        : '; update check disabled'));
  } catch (error) {
    log('error', `failed to initialise; model routing is disabled: ${error?.stack ?? error}`);
  }
}

export {
  readConfig,
  applyRoute,
  effectiveRouteOf,
  parseVersion,
  compareVersions,
  installedVersion,
  profileHint,
  delegationPolicyText,
  skillNamesOfEvent,
  parseSkillMarkdown,
  autoplanSkillDefinition,
  selectionModelOf,
  sameSelection,
  planningSkillInMessages,
  modelDirectivesInMessages,
  normalizeDirectiveState,
  applyDirectivePatches,
  resolveModelDirective,
  directiveReferenceParts,
  commandGestureInMessages,
  commandArgumentAfter,
  readImageGestureInMessages,
  CHECK_ROUTE_PATH,
  normalizeReadImageCommand,
  normalizeQuickTaskCommand,
  normalizeHardTaskCommand,
  DEFAULT_PLANNING_KEYWORDS,
  DEFAULT_PLANNING_SKILLS,
  DEFAULT_READ_IMAGE_COMMAND,
  DEFAULT_QUICK_TASK_COMMAND,
  DEFAULT_HARD_TASK_COMMAND,
  DEFAULT_VISION_KEYWORDS,
};
