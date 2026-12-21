# @darkbear9494/dsh-model-manager

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

This project is licensed under [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).

A host-half plugin for DeepSeek Harness that assigns models to four roles — `main`, `planning`,
`execution`, `vision` — routes delegated work by role, and reports which model every subagent
actually used. Version **0.10.5**.

## Highlights

- **Four-role routing.** The delegation label is the contract: a leading `plan:` / `vision:` prefix decides the tier outright; keyword matching is the fallback.
- **Message-authored `@model` pins.** A direct Chinese/English directive pins a role to a model for the whole session — durable projection, replayed on restart/resume/fork, inherited by children, suppresses failover, never guesses on ambiguity.
- **One-turn command + sticky modes.** `/readimage` runs one message (with images) on `vision` and expires. `/quicktask` and `/hardtask` are sticky session **modes**: the first message switches every later turn to `execution` / `planning` until turned off — by the **mode chip** that appears beside the plan chip while the mode is on, or `/<name> off`. The mode is durable (survives restart and resume) and `/readimage` still wins its own turn.
- **Per-session failover reset.** `/reset-dmm` clears the current session's failover cursor and pending recovery state so its next request tries the preferred route again; other sessions and configuration are untouched.
- **Planning-skill escalation.** Invoking `grilling` / `grill-me` puts the session on `planning` for its life. The bundled `/autoplan` skill plans on the planning tier, then implements on `main` with no approval gate.
- **Auto-delegation policy.** `off` / `balanced` / `eager` system-prompt section teaching the top-level agent to plan and dispatch subagents.
- **`model_manager` tool.** Read-only `report` / `routes` / `usage` / `client` / `update`, plus a per-session model-usage panel in the session header.
- **npm update checks.** Surfaced in the host log, the tool, the settings card, and a session-header chip.
- **Web settings card.** Volatile hot-reload edits. Works on DSH 0.1.x (request rewrite) and 0.2.x/0.3.x (`agent.model.select()`).

## Install

One command — from the registry, straight from GitHub, or from a working copy:

```bash
# from npm
dsh plugin --profile desktop add @darkbear9494/dsh-model-manager@latest

# from GitHub, no registry involved; needs git access to the repo
dsh plugin --profile desktop add github:jyshangguan/dsh-model-manager

# from a working copy (path must be absolute)
git clone https://github.com/jyshangguan/dsh-model-manager.git
dsh plugin --profile desktop add /absolute/path/to/dsh-model-manager
```

GitHub `main` is **0.10.5**; the npm `@latest` release follows on publish (until then it
serves 0.10.0), so the GitHub form and a working copy give you the current code — no build
step, and the registry tarball is the same tree that `main` holds. Use the profile your app actually boots:
`dsh web` / the Web GUI run `web`, the desktop app runs `desktop`. A plugin installed into the
wrong profile is invisible. The Plugins page **Add plugin** field accepts the same four forms
(package name, `github:…` or an `https://github.com/…` URL, absolute directory, local `.tgz`).
Re-running the add command with `@latest` is also the upgrade path.

After installing, **restart the harness once** (the client-module boot manifest caches package
metadata until restart) and confirm the row mounted: `plugin_manager` `list_plugins` should show
`model-manager`, `enabled: true`, `fiberPhase: active`.

Install notes worth knowing:

- **The scoped name is load-bearing.** The bare name `dsh-model-manager` is a *different* npm plugin; installing it auto-registers that one, and two rows sharing an id abort startup with `duplicate loader entry id`. The scope `@darkbear9494` must equal the publishing npm account.
- **Runtime gate.** `peerDependencies["@deepseek-ai/dsh"]` is `>=0.1.7-rc.2 <0.3.0`, checked with prereleases included, so the whole 0.1.7–0.2.x line installs without an exemption; an incompatible runtime is refused with an `allow-version … --accept-risk` command.
- **Working-copy installs are linked, not copied.** Point the optional schema dependency at the harness's copy once per machine, or the Settings card (and two test assertions) degrade:
  ```bash
  mkdir -p node_modules/@deepseek-ai
  ln -s "$(npm root -g)/@deepseek-ai/dsh/node_modules/@deepseek-ai/schemastery" \
        node_modules/@deepseek-ai/schemastery
  ```
  Without it the plugin still routes (`Config` degrades to `undefined`, `readConfig` normalizes the raw config); only schema validation and the Settings form are skipped.
- **Renaming a linked install needs a restart.** `remove_bundle` leaves the old symlink in the profile's `node_modules` (delete it yourself), and a running host cannot import a package name that did not exist at boot — remove the old name, install the new one, restart once.

## Quick start

The bundle ships a layer that inserts row `model-manager` with sensible defaults (see
[Configuration](#configuration)). Override it from the profile's own `cordis.patch.yml` by id —
or edit the same values live on the Settings card (设置 → 模型管理器):

```yaml
- id: model-manager
  config:
    pick: first
    roles:
      main:
        models: []                     # leave the composer choice alone
      planning:
        models:
          - provider: pku-corpus
            model: qwen3.8-max-0902
      execution:
        models:
          - provider: pku-corpus
            model: qwen3.8-flash
      vision:
        models: []                     # falls back to execution
    strategy:
      mode: hybrid
      autoDelegate: balanced
```

> An id override **replaces `config` wholesale, never deep-merged**. Restate every key you want
> to keep; an override that sets only `strategy.mode` also drops every role route.

## How routing works

Each role holds an ordered list of routes `{ provider, model, reasoningEffort? }`. Exact duplicate
routes are ignored when the config is read (with a warning), so a repeated entry cannot turn a
failover into a request for the same model again; different `reasoningEffort` values remain
distinct candidates. The settings card enforces the same rule at the source: a role's model
pickers never offer a model another row already uses, so the same model cannot be selected twice
in one role. A role with no models resolves to no route and its requests pass through
unchanged — except `vision`, which falls back to `execution`. A subagent never uses `main`.

| Role | What it is for | When it applies | Bundled default |
| --- | --- | --- | --- |
| `main` | The top-level agent. | Non-subagent requests outside plan mode and outside any active planning skill. | `[]` (composer choice left alone) |
| `planning` | Reasoning, design, analysis, research. | Top-level requests in plan mode **or** after a listed planning skill was invoked; subagents whose label matches a planning keyword (and no vision keyword). | `pku-corpus/qwen3.8-max-0902` |
| `execution` | Default tier for delegated implementation. | Every subagent matching neither keyword list (including an empty label); the vision fallback. | `pku-corpus/qwen3.8-flash` |
| `vision` | Image, screenshot, chart, OCR work. | Subagents whose label matches a vision keyword. | `[]` (falls back to `execution`) |

**Label classification** (subagents only; `session.header.origin === 'subagent'`). The label is
the `description` passed to the `subagent` tool. Matching is case-insensitive, anchored at a
leading word boundary, prefix-first:

1. Empty label → `execution`.
2. Leading `plan:` (whitespace ignored) → `planning`.
3. Leading `vision:` → `vision`.
4. Any `visionKeywords` match → `vision`.
5. Any `planningKeywords` match → `planning`.
6. Else `execution`.

The leading prefix is authoritative — `"plan: analyse the screenshots"` is planning work; among
keyword matches vision is tested before planning, so a label matching both lands on `vision`.
Keywords match word *prefixes* (`plan` matches `"planet"`, `screenshot` matches `"screenshots"`),
but a leading boundary stops `spec` matching `"inspect"`; regex metacharacters are escaped
(`pkg.io` matches literally). Built-in lists and tuning: [Configuration](#configuration).

**Distribution mode** (`strategy.mode`) decides whether the selected role route is written:

| Mode | Behaviour |
| --- | --- |
| `hybrid` (default) | Top-level requests are rewritten whenever the role has a route. A subagent is rewritten only when inheritance is provable (below); anything else is respected as the child's own choice. |
| `managed` | The role route is always applied, overriding an explicit per-delegation `provider`/`model`. |
| `advisory` | Never rewrites; classifies and records the model actually used. |

`enabled: false` makes the whole manager observe-only regardless of mode. Under `hybrid`, pass nothing and the role decides; pass an explicit `provider`/`model` to the delegation tool and your choice survives.

**A composer pick is not a routing lock.** Whenever the active role has an automatic route, that
route applies whether the session is on the deployment default or on a model picked in the main
UI; if the role has no route, the current/composer route remains the fallback. The only lasting
user-level override is a [message-authored pin](#message-authored-model-pins).

**Subagent inheritance** (the `hybrid` gate) — three rules, all comparisons by value:

- **Manager-owned.** The child's route equals the route the manager last applied to it, so a
  long-running child stays managed even after its parent goes away. An explicit choice is never
  re-adopted (`advisory`, respected-explicit and passthrough record no ownership).
- **Parent's effective route.** The parent's latest request header owns `provider`/`model`
  (creation options are only the pre-first-request fallback), mirroring DSH's own
  `parentAgentOptionsForDelegation`. A child whose resolved route differs is an explicit choice
  and is respected.
- **Unresolvable lineage fails closed.** No provable parent and not manager-owned → the child
  keeps its own route (`lineage unresolved (child route respected)`). Use `managed` to route
  regardless of lineage.

A `round-robin` advance is committed **only when a route is actually applied**; advisory passes
and both kinds of respected route leave the rotation where it was.

**Selection strategy** (`pick`) is one top-level value for every role: `first` (default) treats each list as a failover chain; `round-robin` rotates across it. The failover cursor is tracked per **(session, role)**, so one tier's wear never pushes another tier off its first model. Rotation counters are per-role and per-process (reset on restart); routing is per LLM request, so a `round-robin` role can rotate between the steps of one turn.

**Failover** (`agent/request-error`): downstream recovery (same-model retry, compaction, image offload) is asked first and stays authoritative; only when all decline does the manager advance the role's cursor — on provider failures (`SERVER`, `RATE_LIMIT`, `TIMEOUT`, `AUTH`, `QUOTA`, `HTTP_5xx`, …), never on `ABORTED`, `INVALID_REQUEST` or `IMAGE_OFFLOAD_REQUIRED`. At most 3 switches per step and at most 3 automatic continuations per failure episode; under `first` the chain walks to its end and stops (no wrap), `round-robin` wraps; a pinned attempt suppresses failover entirely. On DSH 0.2.x the failed step ends after the selection and the manager bridges the boundary with one automatic continuation turn (source `model-manager-failover`), so the task resumes on the next model without waiting for the user; a successful response or a fresh human prompt resets the continuation budget.

**Reset failover.** The fixed, per-session `/reset-dmm` command takes no arguments. It clears the invoking session's failover position, so that session's next request tries its preferred route again. It does not change configuration.

**DSH 0.2 selection contract.** 0.2 fixes provider/model/reasoningEffort at step preparation and aborts a turn whose `agent/request` proposes another route, so the manager selects with `agent.model.select()` at `agent/inbox/claimed` (before the first step) and corrects later steps at `agent/pre-step`; `agent/request` is observe-only. On 0.1.x (no selection surface) it rewrites the request as before. On 0.2.x a failure advances the cursor, selects the next model for the *next* request, and then sends one automatic continuation message (`model-manager-failover`) from the failed turn's idle boundary — the failing step still ends rather than retrying a known-down model, but the task continues on the next model at once. 0.1.x keeps the same-step retry. `routes` reports the live transport on its `Routing transport:` line.

**Vision → execution fallback.** With `vision.models` empty, vision requests are served from the execution role's models (role still recorded `vision`, using execution's rotation counter); `routes` marks the role `(via execution)`, and passes through if execution is empty too. `routes` also audits the effective vision route's image capability through the `llm` service (`ok` / `NO IMAGES` / `unknown` / `unresolved`); boot warns only for `NO IMAGES`.

**Safety.** Neither half may break the harness: the schema dependency is guarded (missing → routing still works), every optional service is probed and wrapped, `apply` has a backstop that degrades routing instead of failing startup, a bad live edit keeps the previous config, unknown keys are logged not ignored, and `model_manager` is read-only.

## Message-authored model pins

A direct user message can pin a role to a model for the **whole session**, in Chinese or English:

```text
这个任务的主模型请使用@kimi-k3.1-pro来执行，理解模型用@glm-5.3-prime来执行
Use @kimi-k3.1-pro as the main model and @glm-5.3-prime as the understanding model.
Set the main model to @kimi-k3.1-pro and the planning model to @glm-5.3-prime.
```

| Role | Accepted aliases (case-insensitive for English) |
| --- | --- |
| `main` | `主模型`, `主要模型`, `main model` |
| `planning` | `理解模型`, `规划模型`, `规划与推理`, `推理模型`, `planning [model]`, `reasoning [model]`, `understanding model` |
| `execution` | `执行模型`, `execution [model]` |
| `vision` | `视觉模型`, `图像模型`, `图像识别模型`, `vision [model]`, `image model` |

The grammar requires **role + an assignment verb + `@model`** (a colon also works). Both
role-first (`主模型请使用@x`, `set the main model to @x`, `main model: @x`) and English
mention-first (`use @x as the main model`) forms work. Fenced/inline code, non-user sources,
negated assignments (`不`/`别`/`not`/`don't`) and ordinary `@file` references create no pins. Only
the top-level human's messages are authoritative — a model-authored delegation brief cannot pin
its own session. Children inherit the parent's active pins, including a pin that overrides an
explicitly delegated route.

**Scope is the whole session.** A later `请保持之前模型指定规则` / `Keep the previous model
assignments.` changes nothing. A new directive replaces only that role; unspecified roles stay
automatic. `主模型恢复自动分配`, `Main model: clear the pin`, or `Return to automatic routing for
all models.` clears the corresponding pin(s). Raw directives (not a temporarily resolved provider)
are folded into the `modelManagerDirectives` projection, so restart, resume and fork replay
reconstruct the same intent.

A valid pin bypasses the composer and subagent-route vetoes and **never consumes round-robin or
advances a failover cursor**. A provider failure on a pinned attempt produces no manager retry;
downstream same-model retry and compaction stay authoritative. Other roles keep normal
rotation/failover. Clearing a pin restores the role's next unused automatic route.

**Resolution.** Bare `@model` ids are exact and case-sensitive and must resolve to one provider;
duplicate ids are ambiguous and the manager never picks the first. Use `@provider/model` to
disambiguate or to name an exact route while discovery is cold (everything after the first slash
belongs to the model id). Unknown, incomplete and ambiguous resolutions preserve the current
route, suppress manager failover for that role, and emit an actionable warning rather than
guessing. Role-configured routes are deterministic hints while the async catalog warms; catalog
refreshes follow `llm/adapters-updated` and `llm/models-updated`. On DSH 0.2 the directive is
parsed at `agent/inbox/claimed`, before `model.current()` fixes the first request; the pre-step
observer is the 0.1.x fallback and covers a missed claim. `report` and `routes` list active pins
and their resolved routes.

**Pins compose with the commands and modes.** They choose the *role* for their turns; a pin
chooses the *model* within it. A pinned vision role supplies the pinned model to a `/readimage`
turn; a quick/hard mode's turns are forced onto the mode's role (a `main` pin applies again the
moment the mode is off). An unpinned commanded turn walks its role's failover chain; a pinned one
keeps the suppression.

**Harness caveat.** The composer's picker also overwrites the *deployment default*
(`selectModel` calls `selectForNextRequest` and `agentDefaultModel.saveSelection`), so picking a
model for one session changes what brand-new sessions start on. That is DSH's behavior, not a
model-manager pin.

## /readimage (one turn) and the quick/hard modes

`/readimage`, `/quicktask` and `/hardtask` are real slash commands registered through the harness's
`commands` service (the same service `/plan` comes from), so they appear in the composer's command
autocomplete. `/readimage` puts **one message's turn** on `vision` and expires. `/quicktask` and
`/hardtask` are **sticky session modes** (0.10.0): the first message carrying the token switches
the session to the `execution` / `planning` role — that turn and every later one — until the mode
is turned off.

### Shared contract

- The override is keyed to the **turn number** at `agent/inbox/claimed` and maintained by
  `agent/pre-step`: every step of the commanded turn runs on the role, tool-loop steps included.
  A mid-turn steering message without the gesture does **not** cancel it (same turn).
- While any of them is in force it **outranks plan mode and planning skills** (the most recent
  explicit instruction). Plan-mode tool restrictions still apply — only the model changes.
- Subagent sessions are unaffected; a child's routing stays label-driven.
- The manager **hands back the composer pick** remembered before the override — a UI courtesy,
  not a routing veto: the next plain turn routes by role again. A pick made *after* is newer and
  is handed back instead, never clobbered by a stale memory. On the 0.1.x rewrite path nothing
  was durably selected, so the hand-back is a no-op.
- A command whose role resolves to **no models is inert everywhere**: the handler refuses, the
  cheat sheet stays quiet, and the plain-text gesture does not bind.

### The quick/hard mode contract (0.10.0)

- **Entering.** `/quicktask <text>` (or `/hardtask <text>`) forwards the message as before AND
  latches the mode; a **bare** `/<name>` latches without sending anything (the button depends on
  this); a plain-text gesture works when the commands service is absent. Latching the other mode
  **switches** — it replaces the entry, never stacks.
- **Staying.** Every later top-level turn of the session routes on the mode's role, plain
  messages included, with the command's force authority (failover walks that role's chain). A
  message pin applies again the moment the mode is off.
- **Leaving.** `/<name> off` (the bare word on the token's own line; `off` works even with the
  manager disabled or the role empty, and is idempotent), the **mode chip** in the composer
  (below), or switching sessions. `agent/disposed` cleans the live state.
- **Durable.** Every change appends a `model-manager/mode` event; the `modelManagerMode`
  projection folds it, so the mode **survives restart and resume** (a new conversation always
  starts normal, and a re-latched mode has no pre-mode pick to restore). The engine re-latches
  lazily from the folded log. While a mode is on, consecutive turns do not hand the pick back —
  the hand-back happens once, at mode exit.
- **The mode chip.** Exactly like the plan chip: **nothing renders in normal mode**, and while a
  quick/hard mode is latched a chip appears in the empty `conversation.input.left` slot of the
  composer's bottom tool row, beside the plan chip, labelled 快速 / 深度. Clicking it **turns the
  mode off** — the mode is entered by typing the command, never by the chip. It reads the
  `modelManagerMode` projection (which the Host serves over the Session control stream, so the
  projection declares a `wire` view) and the live config (hidden when the manager is
  disabled/advisory or the active mode's command name is blank), and closes by executing
  `/<name> off` through `remote.commands.execute` — the same chain the plan chip uses for
  `/plan off`.
- **Precedence.** `/readimage` still wins its own turn (the image is physically present); the
  mode latches behind it and resumes. The mode outranks plan mode and planning skills for the
  session's turns while it is on; once off, plan mode (if still active) routes again.

### /readimage

Puts the turn on `vision` (the 图像识别 role). Registered with `input: { hint: 'question about the
attached image(s)', attachments: true }`. **Why a command and not a plain gesture:** on DSH 0.2.x
the harness rejects image attachments at prompt admission with `MODEL_DOES_NOT_SUPPORT_IMAGES`
when the selected model is text-only — *before* any routing hook runs. The command path admits
attachments without that gate; the handler forwards the original line (the `/readimage` token
included) plus the admitted image/file blocks as an ordinary user message via `agent.followup()`,
and the token in the forwarded text names the intent at the claim boundary. Bare `/readimage`
with no text and no attachments returns a usage error; with attachments it forwards the token
plus the images. The plain-text gesture also routes a text-only message carrying the token, but
images still require the command path. Failover walks the vision chain (with the vision →
execution fallback when vision is empty); `report` names the trigger `command:readimage`.

### /quicktask

Switches the session to `execution` (the 执行 role) — the cheap end, for the stretch of work that
does not deserve the main model ("rename this variable", "what does this error mean"). Every turn
after the switch runs there until the mode is off. What differs:

- **Text only, on purpose.** No attachment support is declared; the executor refuses an
  invocation carrying attachments before dispatch, and the handler defends the same contract
  defensively. An image belongs to `/readimage`.
- **No admission gate to bypass.** It forwards plain text, so the registration is mostly
  convenience (palette, hint); a plain-text `/quicktask` gesture switches the mode identically,
  and `/quicktask off` (plain text or command) exits it.
- **Failover walks the execution chain**; there is no fallback below execution (it *is* the
  fallback).
- **Two tokens, one message:** a message carrying both `/readimage` and `/quicktask` binds
  `/readimage` — the image is physically present and only a vision-capable model can serve it.
- **Name collisions are first-wins.** The registry only shadows a duplicate name, so the manager
  resolves a config pointing several commands at one name itself: the earlier command in the
  order read-image → hard-task → quick-task keeps the name, the later is skipped with a warning.

`report` names the trigger `mode:quick` and prints a `Quick/Hard mode:` block while the mode is
latched; `routes` prints a line per command (or says it is disabled / not registered).

### /hardtask

Switches the session to `planning` (the 规划 role) — the capable end, for the stretch of work that
deserves the most capable model the profile has (a root-cause investigation, an architecture
decision, a research-and-synthesize task). Like `/quicktask` it is a **model choice, not plan
mode**: only the model serving the turns changes. What differs from `/quicktask`:

- **Text only, on purpose.** No attachment support is declared; the executor refuses an
  invocation carrying attachments before dispatch, and the handler defends the same contract
  defensively. An image belongs to `/readimage`.
- **Not plan mode.** `/hardtask` changes only the *model* serving the session's turns. Plan
  mode is the harness's own `/plan` command — its own tool restrictions, its whole-session life
  — and `/hardtask` never enters or leaves it: the manager only ever **reads** the plan-mode
  controller, it has no write path. `/plan` stays the one and only way to enter planning mode.
  While the hard mode is latched it outranks plan mode's routing; once the mode is off, plan
  mode (if still active) routes planning again — the same tier, by plan mode's own authority.
- **Failover walks the planning chain** (there is no fallback below planning — the vision role
  falls back to execution, planning does not).
- **Two tokens, one message:** `/hardtask` beats `/quicktask` (a hard task that lands on the
  cheap execution tier may fail outright, while a quick task on planning merely costs more) and
  loses to `/readimage` (the image is physically present).
- **Name collisions are first-wins** in the order read-image → hard-task → quick-task, exactly
  like the other commands.

`report` names the trigger `mode:hard` and prints a `Quick/Hard mode:` block while the mode is
latched; `routes` prints a line per command (or says it is disabled / not registered).

**Configuration.** `strategy.readImageCommand` (default `'readimage'`),
`strategy.quickTaskCommand` (default `'quicktask'`) and `strategy.hardTaskCommand` (default
`'hardtask'`); an explicit `''` disables both the command and the gesture — and an emptied name
also makes a latched mode inert (routing falls back to the role routes until a name returns).
Names are trimmed, lowercased, and must be kebab-case starting with a letter
(`[a-z][a-z0-9]*(-[a-z0-9]+)*`); an invalid name warns and disables the feature. A Settings save
re-registers the command under the new name immediately. All three register even with
`enabled: false` (only the model switch stops; `off` still works); the refusals live in the
handler. The mode chip needs no configuration of its own — it reads the same names and roles.

## Planning skills and /autoplan

`strategy.planningSkills` (default `['grill-me', 'grilling']`) is the user-facing half of the
planning tier: plan mode is the harness declaring thinking work, a skill invocation is the user
declaring the same. Both names ship because `grill-me` is the alias a person types and `grilling`
is the skill it loads. A subagent is never escalated by a skill.

**Three signals count**, each committed before the request it influences: the injected
`skill-invocation` message, a `/name` gesture in direct user text (both read by the durable fold
*and* a prepended `agent/pre-step` observer, so the first request of the turn is covered), and a
model-invoked `skill` `tool/call` (durable fold only — escalates the *next* request). Recognition
uses the harness's own grammar, byte-identical to `dsh-tool-skill`: a kebab-case name and a
`/name` standing alone between whitespace, so prose "grill me on this" matches nothing while the
`skill` call the model then makes does, one request later.

The durable projection `modelManagerPlanningSkill` stores *every* skill the session invoked;
membership is checked against the **live** config on every request, so adding a name reaches a
session that invoked it an hour ago and `[]` switches the trigger off without a restart. The
trigger is **sticky for the rest of the session** (the skill's instructions stay in context);
there is no exit gesture — start a new session or set `planningSkills: []`. Plan mode is consulted
first (trigger `plan-mode`). Entries are trimmed, lowercased, de-duplicated, and non-kebab names
dropped; an absent/non-list value uses the defaults, an explicit `[]` (or all-invalid list)
disables. It is a routing aid, not enforcement: a composer pick does not veto the planning route,
and a `planning` message pin takes precedence. Diagnostics: one log line per switch, a
`Planning skills:` line in `routes`, and `Planning skill trigger: <session> → <skill>` in `report`.

**`/autoplan`** is a bundled skill (registered via `ctx.skills.register` at startup; body
`skills/autoplan/SKILL.md`, read at apply time). Typing `/autoplan <task>` injects its body like
any skill; a model can also load it through the `skill` tool. It turns the two tiers into a
workflow: one `subagent_fork` labelled `plan: design the implementation plan for <task>` designs a
decision-complete, dispatch-ready unit list on the **planning** role (the fork inherits the whole
conversation), then the top level dispatches the independent units together as **execution**-tier
delegations and integrates/verifies on **main** — no approval gate, no `ask_user_question` to
approve, no plan mode, no waiting. `autoplan` is deliberately **not** in `planningSkills` (the top
level must end on `main`). Boundaries: safety prompts/sandbox limits still apply; inside plan mode
the plan-mode rules win; with no planning models the `plan:` unit keeps the inherited route; with
no `subagent_fork` in scope it falls back to plain `subagent`. Override precedence is DSH's: a
project `.dsh/skills/autoplan/` (rank 100) or `.agents/skills/autoplan/` (200) overrides the
bundled runtime copy (250), but `~/.dsh/skills/autoplan/` (400) does **not**. Registration is
optional and degrades to a logged warning; `routes` prints `Autoplan skill: registered` / `not
registered (…)`. It registers even with `enabled: false`.

## Auto-delegation policy

`strategy.autoDelegate` controls a second system-prompt section, `model-manager:delegation`
(order 550, beside the harness's behavioural policy rows):

| Level | What it tells the top-level agent |
| --- | --- |
| `off` | Nothing — no section text. |
| `balanced` (default) | Default to subagents for substantive work: 3+ files, 2+ independent areas, or 4+ tool calls → delegate the decomposition as a `plan:` unit and dispatch the returned units together; delegate a second independent area rather than editing it yourself; keep coordination, single-file edits, user-facing decisions and final synthesis; small mechanical units — lookups, formatting, single-file edits, quick verifications — go out plain-labelled so they run on the fast, cheap execution models; verify what comes back. |
| `eager` | You are the orchestrator: nearly all substantive work belongs in delegations, the decomposition going out as a `plan:` unit first; do work yourself only when no delegation can carry it; small mechanical units — lookups, formatting, single-file edits, quick verifications — are dispatched plain-labelled so they run on the fast, cheap execution models. |

Both levels end with the same labelling block (`plan:` = thinking, `vision:` = images, plain =
execution; prefix decides, keywords fall back) and — under any mode that routes — tell the agent
to **omit `provider`/`model`** on tiered units, because an explicitly named route overrides the
tier under `hybrid`. Rendering is narrow: only an enabled, non-`off` manager, only a depth-0
top-level assembly (not a subagent), and only a scope that actually exposes `subagent` /
`subagent_fork` (probed with `tools.get`). A tier with no models is never advertised; under
`advisory` the omit line is dropped; only resolved tools are named (a fork-only scope keeps the
`subagent_fork` preference). `routes` reports the level; the card offers the three-way select;
the section reads live config, so a saved edit applies to the next request.

## Seeing what ran

The Web UI already attributes each completed Turn to its provider/model (the **用量** button →
**本轮用量** dialog), shown only when Settings → General → Performance & usage is `detailed` (the
default) and every attempt reported exact usage — so a Turn where failover switched models hides
its usage row. There is no harness aggregate *by model for a whole session*; this plugin supplies
one as a **Model usage** button in the session header, folded from the durable log
(`modelManagerUsage`), so it survives restart and is identical after fork/resume/replay. Only
attempts with an exact usage sample and a provider/model on the committed message are counted.

The read-only `model_manager` tool has five actions:

| Action | Returns |
| --- | --- |
| `report` (default) | A `Top-level agents` table (session, role, model, reason, live status, composer/default origin), active message pins, planning-skill, one-turn-command and latched-mode triggers, then the per-subagent table (child, role, model, reason, status, label) and subagent-only totals by role/model. Carries an update line only when a newer release exists. |
| `routes` | Role table (effective models, `note`), shared `pick`, mode, live directives with Chinese/English examples, auto-delegation level, planning-skill list, the turn commands (one-turn `/readimage`, mode `/quicktask`+`/hardtask`), autoplan registration, routing transport, update status, the allow-list audit with YAML for unlisted routes, the vision image-capability check, and the first 8 keywords of each list. |
| `usage` | Request and subagent counts per role/model across the whole process, including top-level turns. |
| `client` | Whether the Host composed the Web client half into the browser boot graph, the bundle route, and the graph revision. Use it when the settings card does not appear. |
| `update` | Forces a fresh update check; installed vs latest, registry, timestamp, and the paste-ready upgrade command with the live profile name. |

`report` and `usage` read **process-local** state; a restart clears them (a subagent that finished
before a restart reappears as `(not yet routed)`, role `?`). For restart-surviving history use the
per-session usage panel. Shortened `report` example (0.1.x request-rewrite path):

```text
Top-level agents — 1

session      role       model                            reason                                       status    the session model was
-----------  ---------  -------------------------------  -------------------------------------------  --------  --------------------------------
a1b2c3d4-e  main       pku-corpus/main-tier             applied                                     running   composer pick; automatic routing still applies

Subagent model report — 2 subagent(s)

child       role       model                            reason                                       status    label
----------  ---------  -------------------------------  -------------------------------------------  --------  --------------------
7c1f0a92-a  planning   pku-corpus/qwen3.8-max-0902      applied                                      running   "plan: design the migration"
925d4c6e-a  execution  pku-corpus/qwen3.8-flash         applied                                      running   "fix the typo"

mode: hybrid
```

The `reason` column is the outcome for that request:

| Reason | Meaning |
| --- | --- |
| `applied` | The role route was written into the request. |
| `applied (manager-owned)` | The child's route matched the manager's last applied route, so it stayed managed. |
| `message directive (pinned)` | A direct `@model` directive fixed this role for the session; rotation/failover suppressed. |
| `message directive unresolved` | The named model was unknown/ambiguous/unresolvable; current route preserved, nothing guessed. |
| `explicit child route (respected)` | `hybrid` found the child's route differed from the parent's effective route. |
| `lineage unresolved (child route respected)` | No provable parent and not manager-owned; the child kept its route. |
| `advisory (not applied)` | `advisory` classified but changed nothing. |
| `passthrough (role unconfigured)` | The role resolved to no route. |

On DSH 0.2.x the applied rows instead read `step route selected before preparation` / `step route
fixed by the session` (the request waterfall is observe-only there). A planning-skill escalation
adds no reason string; the skill is named on its own line under the table. The `status` column is
the harness's live status (`running`, `idle`, …), `live` when no status is exposed, `inactive`
when `agents.get` cannot resolve the child. Labels are flattened to one line, truncated at 42
characters, `"` shown as `'`; the `child`/`session` columns are 10-character id prefixes.

## Update checks

The host reads its own version from `package.json`, fetches the abbreviated packument
`<registry>/@darkbear9494%2fdsh-model-manager`, reads `dist-tags.latest`, and compares with a
prerelease-aware semver comparator. The first check runs ~10 s after boot (never on the boot
path), then once per `intervalHours`; every failure lands in a logged diagnostic and a
`CHECK FAILED` verdict, never a throw, never touching routing. A newer release is surfaced in
four places: the host log (warn), the `model_manager` `update` action (full report + upgrade
command), a status line in `routes` (always) and `report` (only when available), the settings-card
banner, and a session-header `更新：<latest>` chip. The browser half runs the same comparison
itself (a pinned `VERSION` constant, fetched once per page load plus on `settings/document-updated`
and the banner's Re-check), so the chip can appear the moment the GUI opens; it needs the registry
to answer CORS (npmjs and npmmirror do). Upgrading is re-running the add command, then restarting.

Configuration: `update.enabled` (default `true`; only explicit `false` stops checks),
`update.registry` (default `https://registry.npmjs.org`; http(s) origin only, trailing slashes
trimmed, else fallback), `update.intervalHours` (default `24`; explicit `0` = boot only; fractions
allowed, floored at one minute; absent/malformed/negative → 24). A settings save that changes the
update block re-arms the schedule **and** runs one immediate check.

## Settings card

The client half contributes one configuration card at **设置 → 模型管理器** (`settings.section`,
id `model-manager`) — nothing on the Plugins page — plus two read-only session-header surfaces:
the per-session usage panel (`model-manager-usage`) and the update chip (`model-manager-update`).
The card edits exactly `roles.<role>.models`, the top-level `pick`, `strategy.mode` and
`strategy.autoDelegate`, so the card and the YAML are two views of one config; it never edits
patch files, so a value pinned by a patch layer must be edited in the patch. (The Model check
section below also writes the *provider* namespaces' model-input fields — a different config
surface from this row's own.)

Every control writes on `change` (no Save button); the host re-reads config on
`loader/volatile-update`, so the next request uses the new value without a restart. Writes are
revision-fenced through the row's settings namespace, so a stale write cannot race the host.
Model rows are catalog-fed `<select>`s; a route the catalog stopped advertising stays selectable,
marked `(not in catalog)`, rather than being silently swapped. A role holds each model once: every
row's picker (and the add affordance) excludes the models the role's other rows already use, so the
same model cannot be selected twice in one role, while a row's own current value always stays
selectable. The effort picker appears only when the selected model advertises reasoning efforts.
When the card cannot show values (no form,
unavailable namespace, read-only deployment, catalog loading/empty/failed) it renders a notice
instead of blanking the slot.

The options are the host's **shared model catalog** — `remote.models.catalog()` on DSH 0.2.3+
(the same catalog the composer sees), with `remote.session.modelCatalog()` kept for older builds.
Only registered providers and the models they actually advertise are offered, so dormant pi-ai
providers and models absent from the Models page cannot leak into the pickers. The configurable-
provider directory is still read, but only for its settings target (`settingsNs` / `settingsPath`)
and per-model input-modality hints — never as the option list.

The card body is three **collapsible sections** (collapsed by default; the header button unfolds
each one, and a no-form render still offers the third): **模型配置** — the four role editors
(the models each role uses, in fallback order); **使用方式** — the shared selection strategy,
the auto-delegation level and the distribution mode; **模型检查** — the independent model
check described next.

### Model check

Below the distribution mode the card carries a **Model check** section (0.8.0; redesigned in
0.8.1). **实测**, the single button next to the model select, is the whole interaction: one
request returns both the config facts and both probe verdicts, and the current config is
always visible in the editor below.

- **配置声明 (declared config)** — what DSH's adapters will actually send, carried in the
  same probe response: whether the route is registered, whether the model is advertised,
  which input modalities the config declares, and where that declaration comes from (the
  model entry itself, or the inherited provider default — pi-ai models with no explicit
  `input` inherit `defaultInput`, i.e. text-only). A note says exactly what this is:
  a statement about the config file, not about the endpoint.
- **实测 (probes)** — what the endpoint actually answers, ONE button running both
  probes: a tiny text generation through the llm stream (also the latency baseline)
  and the image probe, which asks the provider's gateway DIRECTLY (see the next
  bullet — the raw usage's image tokens are the only exact signal). The probe image
  is 16×16 because the qwen-omni family rejects sides ≤10px, which made a 1×1 probe
  report a vision model as text-only. A refusal is a failure carrying the gateway's
  own message — e.g. a text-only model answers "The current model only supports
  text modality" — and a request that succeeds WITHOUT counting the image is
  **ignored** (the gateway dropped it silently — glm-5 answers the request, then
  tells you the picture is "Missing"): such a route must not be configured for
  image input. Detection never writes config.
- **直连实测 is the primary image verdict** — 实测 is independent of DSH's declared
  config by design, so the image probe ALWAYS asks the provider's own gateway first,
  built from the live settings profile (baseURL + the credential its `apiKeyEnv`
  names — resolved, never stored): one openai-completions request with the probe PNG,
  classified by the raw usage — image tokens counted → ok; an HTTP error → the
  gateway's code and message; a 200 without counted image tokens → **ignored** (the
  gateway dropped the image). This is the only exact signal: pi-ai serializes an
  image request as the image part PLUS a text handle, so the llm-stream input-token
  count inflates even when the gateway drops the image (glm-5 live: 6 input tokens
  direct, 171 through the adapter — a "count above baseline" heuristic reported that
  as image support, which it never was). Only providers that cannot be probed this
  way (other protocols, no baseURL) fall back to the llm stream — which then reports
  request completion only and claims no drop detection.

When the direct probe cannot run (a provider on another protocol, or without a `baseURL`),
the image row of a text-only model reports **已跳过** with that reason — tick 图像 in the
editor below (the write lands in `cordis.patch.yml` and is live immediately), then press
实测 again; the image probe now runs through the llm stream for real.

The browser half calls the host through `POST /model-manager/api/check` on the GUI's own
webserver (`probes: { text, image }` selects what to run; a plain read sends no request). That
service is optional: a headless composition serves no route, the card says so and points at the
same operation's other caller — `model_manager(action: "check")` with `provider`, `model` and
`probe: 'none' | 'text' | 'image' | 'both'` (one implementation, two callers).

Under the result sits the **accepted input** editor, the surface stock DSH does not give you
(you would hand-edit `cordis.patch.yml`): for `llm-pi-ai` providers it writes the model entry's
`input` (`modelOverrides.<id>` for builtins without a models list), for the direct DeepSeek
adapter `inputModalities` — clearing `imagePixelBudget` / `imageMaxBytes` when image is removed,
exactly as the stock Models page would. The checkboxes state where the write lands: **straight
into that provider's `cordis.patch.yml` section, live immediately, no restart** — reloading the
catalog on save. A provider whose settings layout the card does not know stays read-only and
shows the YAML snippet instead.

A custom model entry (a hand-written row in a provider's `models` list) can also be **deleted
from here**: 删除此模型 arms on the first click, 确认删除？ fires on the second, and the entry is
spliced out of `cordis.patch.yml` (an array-index `unset`, the settings domain's own removal
semantic). The catalog reloads, so the model disappears from every option list — the check
select, the role pickers, the stock Models page — and any role that still referenced it is
rewritten without it, so no "(not in catalog)" ghost survives. Builtin providers' models
cannot be deleted this way (they come from the installed catalog; only their override can be
edited), and the **agent default model is refused with a notice** (the `agent-default-model`
row's fields are all volatile, so the card reads the live default): change the default first,
then delete.

## Configuration

Config is the `config` of row id `model-manager`. `roles`, `strategy`, `update`, `enabled` and
`pick` are declared `volatile`, so a saved Settings edit is committed in place and re-read on
`loader/volatile-update` (keyword matchers rebuilt) — effective on the next request, no restart.
A value that cannot be re-read logs `could not reload settings; routing keeps the previous
config: …` and the previous config stays in force. Complete key set (schema defaults in comments):

```yaml
- id: model-manager
  config:
    enabled: true             # default: true; only an explicit false makes the manager observe-only
    pick: first               # default: first; "first" | "round-robin" — ONE strategy for every role
    roles:
      main:
        models: []            # default: [] — empty leaves the composer/model selection alone
        note: ''              # default: none — free text, printed by `routes` under the role only
      planning:
        models: []            # schema default: [] (this package's layer sets pku-corpus/qwen3.8-max-0902)
      execution:
        models: []            # schema default: [] (this package's layer sets pku-corpus/qwen3.8-flash)
      vision:
        models: []            # schema default: [] — empty falls back to the execution role
    strategy:
      mode: hybrid            # default: hybrid; "hybrid" | "managed" | "advisory" (unknown → hybrid)
      # visionKeywords: omitted = the 19 built-ins; any list replaces them; [] DISABLES the classifier
      # planningKeywords: omitted = the 24 built-ins; [] DISABLES the classifier
      # planningSkills: omitted = ['grill-me', 'grilling']; [] DISABLES the trigger
      readImageCommand: readimage  # default: readimage; '' DISABLES the command and the text gesture
      quickTaskCommand: quicktask  # default: quicktask; '' DISABLES the command and the text gesture
      hardTaskCommand: hardtask    # default: hardtask; '' DISABLES the command and the text gesture
      historyLimit: 300       # default: 300; any positive value floors to an integer, minimum 1
      autoDelegate: balanced  # default: balanced; "off" | "balanced" | "eager" (unknown → balanced)
    update:
      enabled: true           # default: true; only an explicit false stops the checks
      registry: https://registry.npmjs.org   # any npm-compatible registry (npmmirror works)
      intervalHours: 24       # default: 24; explicit 0 = check at boot only
```

Each `models` entry:

| Key | Required | Default | Meaning |
| --- | --- | --- | --- |
| `provider` | yes | — | Provider id, e.g. `pku-corpus`. |
| `model` | yes | — | Model id, e.g. `qwen3.8-flash`. |
| `reasoningEffort` | no | none | Applied as the route's reasoning effort when the manager writes the route. |

`readConfig` behaviours worth knowing:

- A route missing `provider` or `model` is dropped, not fatal; a role whose every route is invalid
  behaves like an empty role. Provider/model/effort strings are trimmed.
- Unknown keys are reported at three levels (row, role, route). A legacy per-role `pick` warns
  that it moved to the top level in 0.2.0 and is ignored; the snake_case `reasoning_effort` alias
  is called out by name with the correct key.
- The keyword lists: an absent key uses the built-ins, **any** list (including `[]`) replaces
  them, and `[]` switches that classifier off. Entries are trimmed and empties dropped.
- `planningSkills` normalizes further (lowercased, de-duplicated, non-kebab dropped), so an
  all-invalid list equals `[]`. Membership is checked against live config every request.
- `readImageCommand` / `quickTaskCommand` / `hardTaskCommand`: absent/non-string → the default;
  `''` disables; an invalid name warns and disables. If two resolve to one name, the earlier
  command in the order read-image → hard-task → quick-task keeps it (first-wins).
- `historyLimit`: any positive finite number floors to an integer ≥ 1; `0`, negative, non-number
  or absent all mean 300.
- Switching a request to a different route **drops an inherited reasoning effort** unless the role
  names one (the destination model may reject the previous effort; `prepareCall` does not clamp).
- A profile id override **replaces `config` wholesale** — restate every key you want to keep.

The built-in keyword lists (used when a list is absent):

```text
vision   (19): vision, visual, image, images, screenshot, screen shot, ocr, diagram,
               chart, plot, photo, picture, png, jpg, jpeg, webp, gif, ui mock, render
planning (24): plan, planning, design, architect, architecture, analyse, analyze,
               analysis, research, investigate, review, critique, strategy, reasoning,
               reason, compare, evaluate, assess, spec, specification, decompose,
               breakdown, proposal, root cause
```

There is no `figure` in the vision list on purpose ("figure out the bug" is reasoning work); a
genuine figure-reading unit can say `vision: read figure 3`, or re-add `figure` via
`strategy.visionKeywords`. `routes` prints the first 8 entries of each list (`…` when more,
`(disabled)` for an emptied list). The routing cheat sheet (system-prompt section `model-manager`,
order 60) lists each role's effective models, teaches the label contract, and is empty when no
role has models; it adds the planning-skill and command notes only while their tier has models.

## The allow-list gotcha

The profile's `subagent-model-selection-settings` row (`.allowedModels`) constrains what an agent
may **name**. The delegation tool's gate returns early when a call names no
`provider`/`model`/`reasoning_effort`, so:

- **Role routing is not blocked by the allow-list.** The manager rewrites *inherited* delegations,
  which name nothing, so a route outside the list still serves them.
- An agent that **explicitly** names an unlisted route is refused at delegation time
  (`child LLM route "…" is not allowed for this Session`), and that route is absent from
  `list_subagent_models` — invisible to agents even while the manager uses it.
- The list is sampled per session when it receives its delegation tools, so a session started
  before an edit keeps the old list until recreated. With `enabled: false`, no subagent can
  select a model at all.

The plugin only **reads** the list — inserting a second row would abort startup with
`duplicate loader entry id`. If any role's effective route is unlisted (including a vision →
execution fallback) it warns at boot and `routes` renders the audit plus the exact YAML to add:

```text
Allow-list: enabled, 4 route(s) currently dispatchable
  allowed   planning   pku-corpus/qwen3.8-max-0902
  allowed   execution  pku-corpus/qwen3.8-flash
  BLOCKED   vision     pku-corpus/mystery
  BLOCKED   vision     pku-corpus/broken

2 role route(s) are not in the subagent allow-list. This does NOT block role routing;
add them to `.allowedModels` to make them selectable:

      - provider: pku-corpus
        model: mystery
      - provider: pku-corpus
        model: broken
```

Paste the snippet under `allowedModels:` in the profile patch, restating the whole config (an id
override replaces `config` wholesale):

```yaml
- id: subagent-model-selection-settings
  config:
    enabled: true
    allowedModels:
      - provider: pku-corpus
        model: qwen3.8-flash
      - provider: pku-corpus
        model: qwen3.8-max-0902
```

`routes` distinguishes three unreadable states: no such service in the composition (a missing
feature), model selection disabled (subagents cannot choose at all), and the settings owner
refusing to report (an enabled policy with an empty `allowedModels` — a broken deployment, also
logged at boot).

## Testing

```bash
npm test
```

Runs the suites in child processes and aggregates the result — **2452 assertions** across
**23 suites**. Each suite also runs alone: `node test/<name>.test.mjs`. They are plain Node
scripts — no framework, no dependency beyond Node, no network, nothing written outside the repo.
Two optionally pin expectations against the **real** harness internals (`dsh-subagent`'s
`resolveChildAgentOptions` and the allow-list gate); `test/paths.mjs` finds DSH from the `dsh`
executable on `PATH` or `DSH_INSTALL_DIR`, falling back to a local re-implementation with a `WARN`
when neither resolves.

| Suite | Assertions | What it pins |
| --- | --- | --- |
| `packaging` | 39 | Scoped-name agreement across all halves, publishability, the semver runtime gate, tarball completeness, and the shared release plumbing (client `VERSION`, packument path, patch defaults). |
| `routing` | 12 | The four roles route as documented; prefix beats keywords; explicit child route respected; tool and both prompt sections register; malformed configs survive. |
| `delegation` | 46 | Policy normalization, section registration/order, every rendering gate, tier awareness, and the omit-`provider` rule. |
| `update` | 58 | Version parsing/comparison, config normalization, the check end-to-end with mocked fetch, status lines, log levels, scheduling, and volatile re-arm. |
| `edge` | 561 | Hostile configs, keyword anchoring, the prefix rule, `[]`-disables vs absent-defaults, the pick migration, rotation/ownership rules, volatile reload, every reason string, report/usage/routes output, allow-list YAML round-trip, and duplicate-route dedupe. |
| `failover` | 39 | The chain and every guard (terminal codes, downstream passthrough, per-step cap, round-robin wrap, single-model/disabled roles), per-(session, role) cursor isolation, and duplicate entries that cannot trap the chain. |
| `client-structure` | 86 | The client loads via `window.__ModuleLoader__`, requires only `react`, registers locale + exactly four surfaces (settings card, usage, update chip, composer mode chip), drives the settings form, renders usage, pins the mode chip's exit behaviour, guards, failures, locale, and tokens, and pins the role editor's duplicate-model guard. |
| `client-diagnostic` | 17 | Every branch of `model_manager` action `client`, including a bundle the Host will not serve and one serving the wrong id. |
| `usage-projection` | 59 | The five projections under their own keys (usage, selection, planning skill, directives, quick/hard mode), the per-session usage fold (bucket sums, unsafe-count refusal, stream recovery, per-route attribution, immutability, schema rejection), and the mode fold. |
| `directive-parser` | 52 | Chinese/English role-first/mention-first parsing, all aliases, keep/clear gestures, exclusions, patch folding, provider-qualified splitting, and catalog resolution cases. |
| `message-directives` | 44 | Real-engine pins: selection before the first 0.2 request, composer precedence, durable replay/override/clear, parent/child inheritance, no rotation consumption, pinned/unpinned failover, 0.1 fallback, diagnostics. |
| `explicit-selection` | 25 | Composer selections no longer veto `main` under hybrid/managed; rotation not secretly consumed; the top-level report table and reason-column padding. |
| `planning-skills` | 100 | The skill → planning escalation: the event fold over all three records, config normalization, the projection, the live pre-step signal, the durable signal, plan-mode precedence, and both diagnostic surfaces. |
| `autoplan-skill` | 46 | The frontmatter parser, the shipped definition satisfying the runtime contract and carrying its load-bearing instructions, registration and every degradation, and the invariant that `/autoplan` is not a planning skill. |
| `model-select` | 52 | DSH 0.2's selection contract: claim-boundary selection per trigger, observe-only request identity, pre-step correction, failover selecting the next model, its automatic continuation (sent on idle, capped, reset on success, skipped after a manual pick, and continuing from a failed inherited first-step route), duplicate first routes treated as one failover slot, and the 0.1.x rewrite fallback. |
| `subagent-catalog` | 19 | DSH 0.2.x subagent surface: `subagentCatalog` projection, header lineage, runInfo parent, and the 0.1.x fallbacks. |
| `readimage` | 178 | The gesture helper and name normalizer, command registration/re-arm, handler forwarding and every refusal, the turn-keyed override lifecycle, composer hand-back and newer-pick rules, precedence, and the 0.1.x path. |
| `mode-command` | 103 | The sticky modes: the `off` grammar, the handler's latch/exit/forward, sticky routing at both seams, the restore-at-exit lifecycle, precedence over plan mode/skills/pins and under `/readimage`, durability (events, re-latch, queued flush), report/routes/cheat-sheet surfaces, the 0.1.x path, and disposal. |
| `quicktask` | 231 | The quick mode on execution: text-only contract, every refusal, the mode lifecycle, both-gesture precedence, chaining, first-wins name collisions, inert-when-empty, hand-back, and diagnostics. |
| `hardtask` | 251 | The hard mode on planning: text-only contract, every refusal, the mode lifecycle, both-gesture precedence both ways, the model-choice-not-plan-mode invariant, chaining, first-wins name collisions, inert-when-empty, hand-back, and diagnostics. |
| `pin-command` | 102 | Pin × mode-command composition on the real engine: pinned vision/execution serving mode turns, pins surviving modes and restart, failover suppression, clear gestures, the 0.1.x path, and the composer policy end-to-end. |
| `check` | 240 | Model check: modalities, live ping, HTTP route, tool action. |
| `client-check` | 90 | Client model check section: fetch contract and input-modality write ops. |

The `readimage` count (178) is without a DSH install; with one, two extra grammar pins bring it to
180 (the totals above include them).

## Limitations

- **Label-driven, not content-driven.** The plugin cannot read a child's message blocks at request time, so an image delegation whose label has no vision keyword is `execution`.
- **Leading-boundary matching matches word prefixes** (`plan` in `"planet"`); first match wins, vision before planning. Two lists cannot express finer precedence.
- **The planning-skill trigger is sticky, no exit gesture.** Start a new session or set `planningSkills: []`; a model-invoked skill escalates only from the next request.
- **Failover is per request, not per step, on DSH 0.2.x** (route fixed at preparation); the manager bridges the turn boundary with one automatic continuation message (a user-role notice, source `model-manager-failover`) naming the failed and the new model. 0.1.x keeps the same-step retry.
- **Directive resolution depends on the live catalog.** A bare id can become unknown/ambiguous if providers change; qualified pins are stable; unresolved pins preserve the route and suppress failover. Image admission precedes any directive switch, so a directive cannot rescue an already-rejected attachment.
- **`/autoplan` is a workflow, not enforcement.** The model decides how faithfully to follow the body; the plugin guarantees only the tiers. A project-level skill file overrides it.
- **`/readimage` overrides are process-live**; a restart loses an in-flight commanded turn's routing. The quick/hard modes are durable instead — a restart or resume re-latches them from the folded `model-manager/mode` events (with no pre-mode composer pick to restore).
- **Images need the command path on a text-only current model** (the admission gate refuses them before any routing hook); the plain-text gesture routes text only.
- **The commands need a `commands` service**; without one they degrade to gesture-only text routing, and images have no path while a text-only model is selected.
- **`hybrid` compares routes by value**, so a child deliberately naming the parent's route is indistinguishable from inheritance and is rewritten.
- **Unresolved lineage under `hybrid` keeps the child's route** (visible as `lineage unresolved`, but a child that should have been managed was not); use `managed` to force.
- **Manager-ownership is sticky** — a child stays managed while its route matches the applied one, even after its parent is gone.
- **`round-robin` is per-process; the strategy is global.** Counters are per-role, reset on restart; a single-model role never advances; an advance commits only on apply; routing is per request, so a role can rotate within one turn.
- **Usage history is in-process** (a `Map` capped at `historyLimit`, LRU-evicted); `report`/`usage` start empty after a restart.
- **`report` totals stay subagent-only** though it lists top-level rows; `usage` counts the whole process — different populations.
- **The `status` column needs the live agent list**; without it every row reads `inactive`.
- **The image-capability check covers only the vision role's effective models**; `unknown`/`unresolved` are reported but never warned at boot.
- **The allow-list audit is informational for routing** — `BLOCKED` means agents cannot name the route, not that role routing failed.
- **The `child`/`session` columns are 10-character id prefixes.**
- **Labels are flattened for display** — one line, truncated at 42 characters, `"` → `'`.
- **`roles.<role>.note` affects only the `routes` table** — no routing decision reads it.
- **`main: []` is the simplest passthrough.** With an automatic `main` route, composer selections are overridden under `hybrid` and `managed`; only a message directive creates a session pin.
- **The card picks only what the catalog advertises.** A retired route stays editable (`(not advertised)`) but cannot be added from the UI; provider/model are never free text.
- **The card has no image-capability information** (no modalities in the catalog); `routes` is the check.
- **A stored effort can be invisible** — picking a different model keeps the previous `reasoningEffort`, and the picker only renders when the new model advertises efforts; clear it in the patch.
- **The card lives in exactly one place (设置)**; the usage surface is read-only.
- **The card needs one restart after installing** (the boot manifest caches package metadata until then).
- **The delegation policy is a prompt, not enforcement.** A model can still do the work itself or name a route under `hybrid`; the policy disappears if the subagent tool is renamed.
- **The update check sees `dist-tags.latest` only** — a newer prerelease/`next` tag is invisible, a lagging mirror reports "up to date"; the browser banner also needs registry CORS.
- **The client banner's "installed" version is a pinned constant** kept equal to `package.json` by a packaging test; bumping one side alone shows a self-inconsistent banner.

## Release notes

- **0.3.0** — auto-delegation policy (`strategy.autoDelegate`) and npm update checks.
- **0.4.0** — the delegation label became a contract (`plan:`/`vision:` prefixes) and failover cursors became per-(session, role).
- **0.5.0** — planning-skill escalation (`grilling` / `grill-me` → the planning tier for the session).
- **0.6.0** — the bundled `/autoplan` skill (plan on the planning tier, implement on main, no approval gate).
- **0.6.1** — DSH 0.2 model-selection contract (`agent.model.select()` before step preparation).
- **0.7.0** — `/readimage`, the first one-turn command (vision, with image admission).
- **0.7.1** — `/quicktask`, the one-turn command's cheap end (execution, text only).
- **0.7.2** — message-authored `@model` session pins; a composer pick is no longer a routing lock.
- **0.8.0** — the delegation policy now sends small mechanical units to the fast, cheap execution tier; a Model check section (plus `model_manager` action `check` and `POST /model-manager/api/check`) reports registered/advertised/input modalities with an optional live one-token ping, and edits pi-ai/deepseek input modalities in place.
- **0.8.1** — Model check redesigned after feedback: the declared config and the endpoint's actual capability are reported separately (a config that says text-only no longer masquerades as a verdict), the one-token ping is fixed (`INVALID_PREPARED_CALL`), and a real **image probe** tests what the endpoint accepts — reading each stream to its terminal chunk so a provider refusal is a failure carrying the gateway's message, not a false ok, and falling back to a **direct gateway probe** (live settings profile + resolved credential) so a text-only-declared model still gets an honest image verdict with no config change. ONE **实测** button beside the model select runs everything (the separate free-read button is gone; its facts ride along in the probe response); detection never writes config; the probe image is 16×16 because the qwen-omni family rejects sides ≤10px; and a request that succeeds without counting the image is reported as **ignored** (the gateway dropped it — observed on glm-5), so a silent-drop route is never configured as image-capable. Saves are stated to land in `cordis.patch.yml`, live without a restart, and a custom model entry can be deleted straight from the card (role references cleaned). Config-declared pi-ai providers (custom gateways the llm discovery refuses) resolve their settings layout through the provider form itself, so their editors work too.
- **0.9.0** — `/hardtask`, the one-turn command's capable end (planning, text only): the turn carrying it runs on the planning role's model — the profile's most capable tier — for one turn only, then routing returns to normal. A model choice, not a mode: `/plan` remains the only way to enter plan mode, and the manager only ever reads the plan-mode controller. Precedence `/readimage` > `/hardtask` > `/quicktask` when one message carries two tokens; `strategy.hardTaskCommand` configures or disables it like its siblings.
- **0.10.0** — `/quicktask` and `/hardtask` become sticky session **modes**: the first message carrying the token switches every later turn of the session to the execution / planning role until it is turned off — by the **mode chip** that appears in the composer's bottom tool row (`conversation.input.left`, beside the plan chip) only while the mode is on, by `/<name> off`, or by latching the other mode. A bare `/<name>` latches without sending a message. The mode is durable (`model-manager/mode` log events + the `modelManagerMode` projection): it survives restart and resume, a new conversation starts normal, and the remembered composer pick is handed back once, at mode exit. `/readimage` stays one-turn and still wins its own turn. Trigger `mode:quick` / `mode:hard`, a `Quick/Hard mode:` report block, routes/cheat-sheet wording, and a new `mode-command` suite (103 assertions) beside the rewritten command suites.
- **0.9.1** — repository landing: commit the 0.8.0–0.9.0 line (the Model check and its 0.8.1 redesign, the delegation policy's execution-tier small units, `/hardtask`) that had lived only in the working tree while npm still served 0.7.2. No code change beyond the version pin and this note — the features are the ones the 0.8.0/0.8.1/0.9.0 entries above describe.
- **0.10.1** — DSH 0.3 compatibility: `readAllowList` now speaks the 0.3 `subagentModelSelection` API (`allowedRoutes()` — `undefined` means the setting is disabled, a throw is a configuration fault) with the 0.2 `current()` path kept as a fallback, and the supported-DSH peer range widens to `<0.4.0`. The settings card now reads the 0.2.3+ host catalog (`remote.models.catalog()`) instead of the removed `remote.session.modelCatalog()`, so its pickers offer only the user's model library — not every dormant pi-ai provider and its full installed catalog. 0.3.0-rc.3 was verified live before the widening: role routing, the `model_manager` tool, and the npm update check all work on it.
- **0.10.2** — failover no longer stops the task on DSH 0.2.x/0.3.x. After the same-model retries are exhausted the manager selects the next route and, once the failed turn goes idle, sends one automatic `model-manager-failover` continuation message, so the next request runs on the new model without a user "继续". At most 3 automatic continuations per failure episode; a successful response or a fresh human prompt resets the budget, and a manual selection after the failure wins. Also fixes the case where the failed request ran a route outside the role chain (subagent first-step inherited route, mid-turn role change): the continuation targets the role's already-selected next route instead of giving up.
- **0.10.3** — adds `/reset-dmm`, which resets failover state for only the invoking session; the next request tries its preferred route again. Also updates the packaging compatibility check to the current installed DSH 0.3.0-rc.4 runtime.
- **0.10.5** — ignores exact duplicate routes when reading each role's chain, preventing a duplicated model entry from trapping failover between identical attempts; failover anchoring now matches `reasoningEffort` as well as provider/model so distinct effort settings stay distinguishable. The settings card now refuses to pick a model a role already uses — each row's picker excludes the other rows' models (the add affordance already did), with fail-closed write guards — so a duplicate cannot be created from the UI either.
