/**
 * @darkbear9494/dsh-model-manager — Web client half.
 *
 * Contributes a configuration page for this plugin's own row on the Plugins
 * page. The row gains a configure control that opens a card with one model
 * picker per role (main / planning / execution / vision) fed by the host's live
 * model catalog, plus the shared selection strategy, the distribution mode and
 * a per-role reasoning effort.
 *
 * Design constraints (from the harness's own plugin practices):
 *   - No Harness Client package is `require`d as a module. React comes from the
 *     browser module table; every other collaborator is a cordis *service*
 *     reached through `inject`. Controls are written here and styled only with
 *     `--dsw-alias-*` theme tokens, so light/dark and future renames degrade
 *     gracefully instead of breaking the entry.
 *   - The host owns the values and the write path: the slot passes a `form`
 *     with `state` (accepted values, revision, writability) and `mutate`
 *     (ordered, revision-fenced path operations). This half never talks to
 *     settings storage directly.
 *   - A component that throws blanks the slot entry, so every render path is
 *     guarded and defaults to a readable notice.
 *
 * Writes are applied immediately on selection — the same pattern the host's own
 * volatile settings cards use. The host half re-reads its config on
 * `loader/volatile-update`, so a change takes effect without a restart.
 *
 * @module @darkbear9494/dsh-model-manager/client
 */
window.__ModuleLoader__.load({
  id: '@darkbear9494/dsh-model-manager',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /**
     * Locale namespace for this card's copy. Deliberately NOT the package name:
     * the namespace is ours, so it stayed put when the package became scoped,
     * which keeps every existing key (`dsh-model-manager.usageTitle`, …) and
     * every translation stable across the rename. The module-loader `id` above
     * is the one string that must track the package name, because the Host
     * composes this half under it.
     */
    const LOCALE_NS = 'dsh-model-manager';
    /**
     * This plugin's own settings namespace — the Loader row id its host half is
     * mounted as. `configForms`/`settings` are keyed by row id; the shipped
     * Subagent settings card binds `configForms.get("subagent-model-selection-settings")`,
     * i.e. its own row id, which is the convention followed here.
     */
    const ROW_NS = 'model-manager';
    /**
     * Key of the session projection the host half folds from the durable log.
     * Must match USAGE_PROJECTION_KEY in lib/index.js: the client only subscribes,
     * it never folds.
     */
    const USAGE_PROJECTION_KEY = 'modelManagerUsage';
    /**
     * Key of the session projection that carries the latched sticky mode.
     * Must match MODE_PROJECTION_KEY in lib/index.js: `{ mode: 'quick' | 'hard' }`,
     * with the key absent or null meaning normal mode. The host half folds it
     * from a durable `model-manager/mode` log event; this half only reads it.
     */
    const MODE_PROJECTION_KEY = 'modelManagerMode';
    const ROLES = ['main', 'planning', 'execution', 'vision'];
    const MODES = ['hybrid', 'managed', 'advisory'];
    const DELEGATION_LEVELS = ['off', 'balanced', 'eager'];
    /**
     * This package's version, pinned for the browser half. The host reads the
     * real manifest; the client cannot (no fs), so this constant is the
     * fallback AND the primary source for the update banner —
     * test/packaging.test.mjs pins it equal to package.json, so a release that
     * forgets to bump both fails the suite instead of shipping a wrong banner.
     */
    const VERSION = '0.10.5';
    /**
     * Registry path of this package. The scoped name is percent-encoded the
     * way npm serves scoped packuments.
     */
    const UPDATE_PACKAGE_PATH = '@darkbear9494%2fdsh-model-manager';
    const UPDATE_REGISTRY_DEFAULT = 'https://registry.npmjs.org';
    const UPDATE_FETCH_TIMEOUT_MS = 10_000;
    /**
     * POST endpoint the host half serves for the "Model check" panel. The browser
     * half cannot import from lib/index.js, so the literal is repeated here and
     * must stay byte-identical to CHECK_ROUTE_PATH there.
     */
    const CHECK_ROUTE_PATH = '/model-manager/api/check';
    /**
     * How long to wait for the legacy session-scoped catalog. The modern
     * session-independent `remote.models.catalog()` is not timeout-gated.
     */
    const SESSION_CATALOG_TIMEOUT_MS = 4000;

    const en = {
      title: 'Model manager',
      sectionConfig: 'Model configuration',
      sectionConfigHint: 'Which models each role uses; the list order is the fallback order.',
      sectionUsage: 'Usage',
      sectionUsageHint: 'How work is picked, delegated and distributed across those roles.',
      summaryEmpty: 'No roles configured',
      summary: 'Model roles',
      help: 'Each role names the automatic route for that kind of work. To pin a role for a session, write for example “主模型请使用@kimi-k3.1-pro” or “Use @kimi-k3.1-pro as the main model” in the conversation.',
      roleMain: 'Main model',
      roleMainHint: 'Top-level agent outside plan mode and planning skills. Unset falls back to the current session route. A composer pick never locks automatic routing; only a direct @model message pins a role, and it stays fixed without rotation or failover until replaced or cleared.',
      rolePlanning: 'Planning and reasoning',
      rolePlanningHint: 'Used in plan mode, while a planning skill such as grilling is active, and for delegations labelled as planning work.',
      roleExecution: 'Execution',
      roleExecutionHint: 'The default tier for delegated implementation work.',
      roleVision: 'Image recognition',
      roleVisionHint: 'Used for image, screenshot and OCR work. Pick a model that accepts images.',
      mode: 'Distribution mode',
      modeHybrid: 'hybrid — take over only when the child inherited the parent route',
      modeManaged: 'managed — always apply the role route',
      modeAdvisory: 'advisory — never rewrite, report only',
      effort: 'Reasoning effort',
      effortDefault: '(model default)',
      loading: 'Loading models…',
      unavailable: 'These settings are not available to this client right now.',
      readOnly: 'This deployment stores settings read-only.',
      saved: 'Saved',
      refused: 'The host refused the change.',
      notInCatalog: 'not advertised',
      providersFailed: 'Some providers could not be listed:',
      noModels: 'No models are advertised yet. Configure a provider route, then reopen this page.',
      noForm: 'This page did not supply configuration values, so the model roles cannot be edited here. Open this plugin\'s own row on the Plugins page to configure it.',
      current: 'Current',
      enable: 'Enable model manager',
      enableHint: 'Off: routes are observed and reported but never rewritten.',
      addModel: 'Add a model…',
      remove: 'Remove',
      moveUp: 'Move up',
      pick: 'Selection',
      pickFirst: 'first — use the top model, fall back down the list',
      pickRoundRobin: 'round-robin — rotate across the list',
      pickHint: 'One strategy for every role. "first" keeps each list as a failover chain; "round-robin" rotates across it.',
      delegation: 'Auto delegation',
      delegationOff: 'off — no delegation policy is added',
      delegationBalanced: 'balanced — delegate multi-step and independent work',
      delegationEager: 'eager — orchestrate: delegate nearly all substantive work',
      delegationHint: 'Adds a system-prompt policy telling the top-level agent to plan and dispatch subagents instead of doing everything itself. Delegated children are never encouraged to delegate further; the policy only renders when the agent actually has the delegation tools.',
      updateTitle: 'Update available',
      updateBanner: 'Update available: {latest} (installed {current}).',
      updateCommand: 'Upgrade: dsh plugin --profile <profile> add @darkbear9494/dsh-model-manager@latest, then restart the harness.',
      updateChip: 'Update: {latest}',
      updateChipHint: 'A newer @darkbear9494/dsh-model-manager is published. Click for the upgrade command.',
      updateRecheck: 'Re-check',
      updateChecking: 'Checking for updates…',
      updateUpToDate: 'Up to date ({version}).',
      updateFailed: 'Update check failed: {reason}',
      orderHint: 'Order is the fallback order: the top model is tried first.',
      usageTitle: 'Model usage',
      usageModel: 'Provider / model',
      usageUncachedInput: 'Uncached input',
      usageOutput: 'Output',
      usageCacheRead: 'Cached input',
      usageCacheWrite: 'Cache write',
      usageRequests: '{count} requests',
      usageEmpty: 'No usage reported for this session yet.',
      usageHint: 'Folded from the durable session log, so it survives a restart. Only attempts that reported an exact usage sample are counted, which is why a Turn where a model failed shows no line here.',
      checkTitle: 'Model check',
      checkSelect: 'Model to check',
      checkRunning: 'Checking…',
      checkRegistered: 'Registered',
      checkAdvertised: 'Advertised',
      checkModalities: 'Input modalities',
      checkNoRoute: 'The host does not serve the check route (headless or older host half). Use the model_manager tool action "check" instead.',
      checkInputEditor: 'Accepted input',
      checkInputText: 'text',
      checkInputImage: 'image',
      checkInputInherit: 'Reset to provider default',
      checkDeleteModel: 'Delete this model',
      checkDeleteConfirm: 'Confirm delete?',
      checkDeleteDefault: 'This model is the agent default — change the default model first, then delete it.',
      checkDeleted: 'Deleted from cordis.patch.yml and removed from the model options ({count} role reference(s) cleaned).',
      checkInputReadOnly: 'This provider\'s settings layout is not editable here.',
      checkYamlHint: 'Edit YAML: under {ns} {path}, set models entries\' input (pi-ai) or inputModalities (deepseek) to [text, image].',
      checkFreeHint: 'A probe sends one real text and one image request; each costs at most one output token.',
      checkDeclaredTitle: 'Declared config (what DSH will send)',
      checkDeclaredInputs: 'Declared input',
      checkDeclaredSource: 'Source: {source}',
      checkSourceEntry: 'the model entry',
      checkSourceDefault: 'inherited provider default',
      checkSourceUnknown: 'the adapter declares nothing',
      checkConfigOnlyNote: 'This is what the config file says, not what the endpoint can do — confirm with a probe.',
      probeSection: 'Probes (real requests, ≤1 token)',
      probeRun: 'Probe all',
      probeNotRun: 'not run',
      probeOk: 'ok',
      probeFailed: 'failed',
      probeIgnored: 'image not counted',
      probeSkipped: 'skipped',
      probeReasonImageNotEnabled: 'image is not enabled in the config',
      probeReasonNoAttachments: 'no attachment store in this composition',
      probeReasonRouteUnresolved: 'the route could not be resolved',
      checkSavedFile: 'Written to cordis.patch.yml — live now.',
      checkSavedHint: 'These checkboxes write the provider\'s own patch config; no restart is needed.',
      checkSavedInherited: 'Not set (inherits provider default: {modalities})',
      modeNormal: 'Normal',
      modeQuick: 'Quick',
      modeHard: 'Hard',
      modeButtonTitle: 'The {mode} mode is on. Click to turn it off.',
      modeErrorPrefix: 'Mode switch failed:',
    };

    const zh = {
      title: '模型管理器',
      sectionConfig: '模型配置',
      sectionConfigHint: '每个角色使用的模型；列表顺序即回退顺序。',
      sectionUsage: '使用方式',
      sectionUsageHint: '如何选择、委派与分发工作到这些角色。',
      summaryEmpty: '未配置角色',
      summary: '模型角色',
      help: '每个角色配置该类工作的自动路由。需要固定时会话内直接写“主模型请使用@kimi-k3.1-pro，理解模型用@glm-5.3-prime”，或使用英文 @model 指令。',
      roleMain: '主模型',
      roleMainHint: '非计划模式且没有规划类技能生效时顶层 Agent 使用的模型。留空回退到当前会话路由。主界面选模不再锁定自动路由；只有对话中的 @模型 指令能固定角色，并在被替换或取消前禁止轮询与故障切换。',
      rolePlanning: '规划与推理',
      rolePlanningHint: '计划模式下使用，规划类技能（如 grilling）生效时也使用，也用于标记为规划类工作的委派。',
      roleExecution: '执行',
      roleExecutionHint: '委派实现的默认档位。',
      roleVision: '图像识别',
      roleVisionHint: '用于图像、截图与 OCR 工作。请选择支持图像输入的模型。',
      mode: '分发模式',
      modeHybrid: 'hybrid — 仅当子 Agent 继承父路由时才接管',
      modeManaged: 'managed — 始终应用角色路由',
      modeAdvisory: 'advisory — 只记录不改写',
      effort: '推理档位',
      effortDefault: '（模型默认）',
      loading: '正在加载模型…',
      unavailable: '当前客户端无法使用这些设置。',
      readOnly: '该部署以只读方式存储设置。',
      saved: '已保存',
      refused: '主机拒绝了此次更改。',
      notInCatalog: '未在目录中',
      providersFailed: '以下供应商无法列出：',
      noModels: '尚无可用模型。请先配置供应商路由，然后重新打开此页。',
      noForm: '此页面未提供配置值，因此无法在此编辑模型角色。请在「插件」页面打开该插件自身的条目进行配置。',
      current: '当前',
      enable: '启用模型管理器',
      enableHint: '关闭时：只观察和记录各会话实际使用的模型，不改写任何路由。',
      addModel: '添加模型…',
      remove: '移除',
      moveUp: '上移',
      pick: '选择方式',
      pickFirst: 'first — 优先用第一个，失败时按顺序向下回退',
      pickRoundRobin: 'round-robin — 在列表内轮流使用',
      pickHint: '所有角色共用这一个选择方式。"first" 把每个角色的列表当作回退链；"round-robin" 在列表内轮流使用。',
      delegation: '自动委派',
      delegationOff: 'off — 不注入任何委派策略',
      delegationBalanced: 'balanced — 多步骤与可并行的任务交给子智能体',
      delegationEager: 'eager — 全程编排：几乎所有实质工作都委派出去',
      delegationHint: '向顶层智能体的系统提示注入委派策略，让它先规划再派发子智能体，而不是事事亲力亲为。被委派的子智能体不会被鼓励继续往下委派；策略只在智能体确实持有委派工具时生效。',
      updateTitle: '有可用更新',
      updateBanner: '有可用更新：{latest}（当前 {current}）。',
      updateCommand: '升级命令：dsh plugin --profile <profile> add @darkbear9494/dsh-model-manager@latest，执行后重启。',
      updateChip: '更新：{latest}',
      updateChipHint: '已发布更新的 @darkbear9494/dsh-model-manager。点击查看升级命令。',
      updateRecheck: '重新检查',
      updateChecking: '正在检查更新…',
      updateUpToDate: '已是最新（{version}）。',
      updateFailed: '更新检查失败：{reason}',
      orderHint: '列表顺序即回退顺序：排在最前的模型优先使用。',
      usageTitle: '模型用量',
      usageModel: '提供方 / 模型',
      usageUncachedInput: '未缓存输入',
      usageOutput: '输出',
      usageCacheRead: '缓存读取',
      usageCacheWrite: '缓存写入',
      usageRequests: '{count} 次请求',
      usageEmpty: '这个会话还没有上报用量。',
      usageHint: '从持久会话日志折叠而来，重启后依然准确。只计入上报了精确 usage 样本的请求，因此某个 turn 发生模型失败切换时不会出现在这里。',
      checkTitle: '模型检查',
      checkSelect: '选择要检查的模型',
      checkRunning: '正在检查…',
      checkRegistered: '已注册',
      checkAdvertised: '在目录中',
      checkModalities: '输入模态',
      checkNoRoute: '主机未提供检查接口（无 Web 服务或 host 半较旧）。可改用 model_manager 工具的 check 动作。',
      checkInputEditor: '接受的输入',
      checkInputText: '文本',
      checkInputImage: '图像',
      checkInputInherit: '恢复供应商默认',
      checkDeleteModel: '删除此模型',
      checkDeleteConfirm: '确认删除？',
      checkDeleteDefault: '此模型为 Agent 默认模型——请先更改默认模型，再删除。',
      checkDeleted: '已从 cordis.patch.yml 删除并从模型选项中移除（清理了 {count} 个角色引用）。',
      checkInputReadOnly: '该供应商的设置布局不支持在此编辑。',
      checkYamlHint: '请编辑 YAML：在 {ns} 的 {path} 下，将 models 条目的 input（pi-ai）或 inputModalities（deepseek）设为 [text, image]。',
      checkFreeHint: '实测发送一次文本与一次图像真实请求，每次最多消耗 1 个输出 token。',
      checkDeclaredTitle: '配置声明（DSH 据此发送内容）',
      checkDeclaredInputs: '声明的输入',
      checkDeclaredSource: '来源：{source}',
      checkSourceEntry: '模型条目',
      checkSourceDefault: '继承供应商默认',
      checkSourceUnknown: '适配器未声明',
      checkConfigOnlyNote: '这只是配置文件写了什么，不代表端点能力 —— 用实测确认。',
      probeSection: '实测（真实请求，≤1 token）',
      probeRun: '实测',
      probeNotRun: '未测试',
      probeOk: '通过',
      probeFailed: '失败',
      probeIgnored: '图像未被计入',
      probeSkipped: '已跳过',
      probeReasonImageNotEnabled: '配置未声明图像',
      probeReasonNoAttachments: '此环境没有附件存储',
      probeReasonRouteUnresolved: '路由无法解析',
      checkSavedFile: '已写入 cordis.patch.yml，立即生效。',
      checkSavedHint: '这些勾选直接写入该供应商的 patch 配置，无需重启。',
      checkSavedInherited: '未设置（继承供应商默认：{modalities}）',
      modeNormal: '常规',
      modeQuick: '快速',
      modeHard: '深度',
      modeButtonTitle: '{mode}模式已开启，点击关闭。',
      modeErrorPrefix: '模式切换失败：',
    };

    /** Styles reference only theme tokens, so light/dark switch with the host. */
    const S = {
      root: { display: 'flex', flexDirection: 'column', gap: '0.9rem', color: 'var(--dsw-alias-label-primary)' },
      help: { margin: 0, fontSize: '0.82rem', color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', flexDirection: 'column', gap: '0.3rem' },
      label: { fontSize: '0.85rem', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      hint: { fontSize: '0.76rem', color: 'var(--dsw-alias-label-secondary)' },
      controls: { display: 'flex', gap: '0.5rem', flexWrap: 'wrap' },
      select: {
        flex: '1 1 16rem',
        minWidth: 0,
        padding: '0.35rem 0.5rem',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '0.85rem',
      },
      // One grid per role: fixed column tracks make every model control start and
      // end at the same x, whatever row it is in or which optional controls show.
      entryGrid: {
        display: 'grid',
        gridTemplateColumns: 'auto minmax(0, 1fr) auto auto',
        gap: '0.35rem 0.45rem',
        alignItems: 'center',
      },
      cellIndex: {
        justifySelf: 'end',
        minWidth: '1.1rem',
        fontSize: '0.75rem',
        color: 'var(--dsw-alias-label-secondary)',
        fontVariantNumeric: 'tabular-nums',
      },
      cellGap: {},
      actions: { display: 'inline-flex', gap: '0.25rem' },
      // Fixed square glyph buttons: no text, so the column width cannot drift
      // with the active locale or with a row having one action instead of two.
      action: {
        width: '1.7rem',
        height: '1.7rem',
        padding: 0,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '0.85rem',
        lineHeight: 1,
        cursor: 'pointer',
      },
      actionOff: { opacity: 0.35, cursor: 'default' },
      selectGrid: {
        minWidth: 0,
        padding: '0.35rem 0.5rem',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '0.85rem',
        height: '1.7rem',
      },
      selectEffortGrid: { minWidth: '7rem' },
      // The add affordance must not look like another configured model.
      selectAdd: {
        borderStyle: 'dashed',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
      },
      cellSpan: { gridColumn: '2 / -1' },
      usage: { position: 'relative', display: 'inline-flex' },
      usageButton: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '0.35rem',
        padding: '0.22rem 0.5rem',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '0.74rem',
        cursor: 'pointer',
        fontVariantNumeric: 'tabular-nums',
      },
      usagePanel: {
        position: 'absolute',
        top: 'calc(100% + 0.3rem)',
        right: 0,
        zIndex: 30,
        minWidth: '17rem',
        padding: '0.6rem 0.7rem',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-2)',
        boxShadow: '0 6px 20px rgb(0 0 0 / 18%)',
        display: 'flex',
        flexDirection: 'column',
        gap: '0.35rem',
      },
      usageHead: {
        display: 'flex',
        justifyContent: 'space-between',
        gap: '0.8rem',
        fontSize: '0.78rem',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary)',
      },
      usageTable: { display: 'flex', flexDirection: 'column', gap: '0.3rem' },
      usageRow: {
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr) auto',
        gap: '0.7rem',
        alignItems: 'baseline',
        paddingTop: '0.3rem',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      usageName: {
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: '0.76rem',
        color: 'var(--dsw-alias-label-primary)',
      },
      usageValue: {
        fontSize: '0.76rem',
        color: 'var(--dsw-alias-label-secondary)',
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
      },
      usageBuckets: {
        gridColumn: '1 / -1',
        fontSize: '0.7rem',
        color: 'var(--dsw-alias-label-secondary)',
        fontVariantNumeric: 'tabular-nums',
      },
      usageEmpty: { fontSize: '0.76rem', color: 'var(--dsw-alias-label-secondary)' },
      toggleRow: { display: 'flex', gap: '0.5rem', alignItems: 'center' },
      checkbox: { width: '1rem', height: '1rem', accentColor: 'var(--dsw-alias-brand-primary)' },
      notice: { fontSize: '0.76rem', color: 'var(--dsw-alias-label-secondary)' },
      warn: { fontSize: '0.76rem', color: 'var(--dsw-alias-state-warn-primary)' },
      error: { fontSize: '0.76rem', color: 'var(--dsw-alias-state-error-primary)' },
      ok: { fontSize: '0.76rem', color: 'var(--dsw-alias-state-success-primary)' },
      summary: { fontSize: '0.8rem', color: 'var(--dsw-alias-label-secondary)' },
      // The update banner: a warn-toned block with the upgrade command and a
      // re-check action, so an available release is actionable, not just stated.
      updateBanner: {
        display: 'flex',
        flexDirection: 'column',
        gap: '0.3rem',
        padding: '0.5rem 0.6rem',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-state-warn-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-state-warn-primary)',
        fontSize: '0.78rem',
      },
      // A collapsible section header: a full-width flex button (never a grid,
      // so the structure suite's grid pin stays true), with the chevron as a
      // separate span so the title itself stays a clean text node.
      sectionHead: {
        display: 'flex',
        alignItems: 'center',
        gap: '0.45rem',
        width: '100%',
        padding: '0.45rem 0.55rem',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '0.9rem',
        fontWeight: 600,
        textAlign: 'left',
        cursor: 'pointer',
      },
      sectionChevron: {
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '0.8rem',
        lineHeight: 1,
        minWidth: '0.8rem',
      },
      sectionHint: { margin: '0.35rem 0 0 0.15rem', fontSize: '0.76rem', color: 'var(--dsw-alias-label-secondary)' },
      updateBannerHead: { display: 'flex', alignItems: 'baseline', gap: '0.5rem', fontWeight: 600 },
      updateBannerText: { color: 'var(--dsw-alias-label-primary)', fontFamily: 'ui-monospace, monospace', overflowWrap: 'anywhere' },
      updateRecheck: {
        alignSelf: 'flex-start',
        padding: '0.15rem 0.5rem',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '0.74rem',
        cursor: 'pointer',
      },
      // The composer mode chip. Same compact geometry as the action buttons in
      // the card (1.7rem tall, 6px radius, no glyph) so it reads as a sibling of
      // the plan chip beside it; only published theme tokens give it color.
      // `position: relative` is for the visually hidden live-error line.
      modeWrap: { position: 'relative', display: 'inline-flex', alignItems: 'center', minWidth: 0 },
      modeChip: {
        display: 'inline-flex',
        alignItems: 'center',
        height: '1.7rem',
        padding: '0 0.5rem',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '0.74rem',
        lineHeight: 1,
        whiteSpace: 'nowrap',
        cursor: 'pointer',
      },
      // A latched mode is the exception state: brand-toned border and body text
      // at the same chip geometry, so it stands out from the neutral composer
      // controls beside the plan chip without a second background treatment.
      modeChipActive: {
        border: '1px solid var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 600,
      },
      modeChipBusy: { opacity: 0.6, cursor: 'default' },
      // Screen-reader-only: the error is spoken, not painted, because the chip
      // is one line in the composer and a visible failure line would shift it.
      modeError: {
        position: 'absolute',
        width: 1,
        height: 1,
        padding: 0,
        margin: -1,
        overflow: 'hidden',
        clip: 'rect(0 0 0 0)',
        clipPath: 'inset(50%)',
        border: 0,
        whiteSpace: 'nowrap',
      },
    };

    const routeKey = (provider, model) => `${provider}\u0000${model}`;
    const parseKey = (raw) => {
      const at = String(raw ?? '').indexOf('\u0000');
      if (at < 0) return undefined;
      const provider = raw.slice(0, at);
      const model = raw.slice(at + 1);
      return provider === '' || model === '' ? undefined : { provider, model };
    };
    const firstRoute = (role) => {
      const models = role && Array.isArray(role.models) ? role.models : [];
      return models.length > 0 ? models[0] : undefined;
    };
    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

    /** Framework hook seat for a page that handed the entry no `useProjection`. */
    const noProjectionSeat = () => undefined;

    /**
     * The mode a `modelManagerMode` projection value names. The host half folds
     * `{ mode: 'quick' | 'hard' | null }`; absent, null and anything unexpected
     * all mean normal mode, so a host half from before this feature (no such
     * projection) reads as normal rather than breaking the chip.
     */
    const sessionModeOf = (value) => {
      const mode = value?.mode;
      return mode === 'quick' || mode === 'hard' ? mode : null;
    };

    /**
     * The configured command name of a mode, trimmed, or '' when the field is
     * absent or blank (a blank name is how a command is disabled).
     */
    const modeCommandName = (configValue, mode) => {
      const strategy = isObject(configValue?.strategy) ? configValue.strategy : {};
      const name = mode === 'quick' ? strategy.quickTaskCommand : strategy.hardTaskCommand;
      return typeof name === 'string' ? name.trim() : '';
    };

    /**
     * One click's effect: the exact command text that turns the ACTIVE mode
     * off. Pure.
     *
     * This chip is an exit control, like the plan chip beside it: it renders
     * only while a quick/hard mode is latched (the mode is entered by typing
     * the command — `/quicktask`, `/hardtask` — never by this chip). The off
     * gesture always uses the ACTIVE mode's configured name, never a literal,
     * because the name is reconfigurable; a blank name means the command is
     * unregistered, so there is no text that could exit and the chip hides.
     *
     * @returns {{ text: string } | undefined}
     */
    const modeOffStep = (activeMode, configValue) => {
      const name = modeCommandName(configValue, activeMode);
      return name === '' ? undefined : { text: `/${name} off` };
    };

    /**
     * The failure text of a mode command's result, or null when it was
     * admitted.
     *
     * Three shapes mean failure here: `execute` refusing (`ok: false`, the
     * documented path), a name the composition does not register (`ok` with no
     * value — the reading the shipped plan chip applies to `/plan off`), and —
     * the one a mode gesture actually hits — a command that RAN and returned
     * `result.kind: 'error'`, e.g. because the manager was disabled or its role
     * emptied between this render and the click. Success carries a value whose
     * `result.kind` is 'success'.
     */
    const modeFailureOf = (result, text) => {
      if (result?.ok === true) {
        if (result.value === undefined) return `unknown command: ${text}`;
        const outcome = result.value?.result;
        return outcome?.kind === 'error' && typeof outcome.text === 'string' && outcome.text !== ''
          ? outcome.text : null;
      }
      const message = result?.error?.message;
      if (typeof message === 'string' && message !== '') return message;
      return String(result?.error ?? 'refused');
    };

    function apply(ctx) {
      const safely = (label, fn) => {
        try {
          return fn();
        } catch (error) {
          try {
            console.warn(`[model-manager] ${label}: ${error?.message ?? error}`);
          } catch {
            /* nothing else we can do */
          }
          return undefined;
        }
      };
      /** Register through `ctx.effect` when present, else directly. */
      const use = (fn, label) => (typeof ctx.effect === 'function' ? ctx.effect(fn, label) : fn());

      safely('locale', () => use(() => ctx.locale.register(LOCALE_NS, { en, zh }), 'model-manager: locale'));
      const t = safely('locale binding', () => ctx.locale.bind(LOCALE_NS)) ?? ((key) => key);

      // -- model catalog ------------------------------------------------------
      // Shared by every card render; invalidated when adapters change.
      let catalog = { status: 'loading', groups: [], failures: [], error: undefined };
      /**
       * Provider metadata and modality hints from the provider directory.
       * Never the option list: the directory includes dormant providers and
       * ignores the user's narrowed model list. Retained only because the host
       * catalog does not carry `settingsNs` / `settingsPath` (needed by the
       * input-modality editor) or per-model `inputModalities` (needed by the
       * Model check select).
       */
      let directoryGroups = [];
      /** The DSH 0.2.3+ `remote.models` catalog service, once mounted. */
      let platformCatalogRemote;
      const listeners = new Set();
      const publish = (next) => {
        catalog = next;
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            /* a broken subscriber must not break the others */
          }
        }
      };
      const subscribe = (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
      const getSnapshot = () => catalog;

      let generation = 0;

      /**
       * Provider metadata and input-modality hints from the global `remote.llm`
       * directory.
       *
       * This is NOT the selectable model list. `listConfigurableProviders()`
       * returns every declared provider — registered or dormant — and
       * `discoverModels()` answers a catalog-backed provider from its full
       * installed catalog, ignoring the models the user keeps in the Models
       * page. Using those groups as options is what filled the role pickers
       * with models the user does not have. The host model catalog
       * (`remote.models.catalog()`, or the legacy `remote.session.modelCatalog()`)
       * is the authoritative option list; this directory exists only for the
       * layout fields and modality hints that catalog does not carry.
       */
      const loadCatalogFromLlm = async () => {
        const listed = await ctx.remote.llm.listConfigurableProviders();
        if (!listed || !listed.ok) throw new Error(String(listed?.error ?? 'listConfigurableProviders refused'));
        const providers = Array.isArray(listed.value) ? listed.value : [];
        const groups = [];
        const failures = [];
        for (const entry of providers) {
          if (entry === null || typeof entry !== 'object' || typeof entry.provider !== 'string') continue;
          const label = typeof entry.displayName === 'string' && entry.displayName !== '' ? entry.displayName : entry.provider;
          if (typeof entry.error === 'string' && entry.error !== '') {
            failures.push({ id: entry.provider, name: label, message: entry.error });
            continue;
          }
          try {
            const answer = await ctx.remote.llm.discoverModels(entry.settingsNs, { provider: entry.provider });
            if (answer && answer.ok && Array.isArray(answer.value)) {
              groups.push({
                id: entry.provider,
                name: label,
                // The provider directory entry names the settings namespace and the
                // path from that namespace's section root to this provider's
                // profile. The input-modality editor needs both to find the write
                // target; the session catalog does not carry them, which is why
                // this half keeps the directory groups separately.
                settingsNs: entry.settingsNs,
                settingsPath: entry.settingsPath,
                models: answer.value
                  .filter((model) => model !== null && typeof model === 'object' && typeof model.id === 'string')
                  .map((model) => ({
                    id: model.id,
                    name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
                    ...(Array.isArray(model.inputModalities) ? { inputModalities: model.inputModalities } : {}),
                  })),
              });
            } else {
              failures.push({ id: entry.provider, name: label, message: String(answer?.error ?? 'discoverModels refused') });
            }
          } catch (error) {
            failures.push({ id: entry.provider, name: label, message: error?.message ?? String(error) });
          }
        }
        return { groups, failures };
      };

      const withTimeout = (promise, ms) => Promise.race([
        promise,
        new Promise((resolve) => { setTimeout(() => resolve(undefined), ms); }),
      ]);

      /** Error text for a Remote failure (object or string). */
      const remoteFailureText = (error, fallback) => {
        if (error === undefined || error === null) return fallback;
        if (typeof error === 'object') {
          const code = typeof error.code === 'string' && error.code !== '' ? error.code : undefined;
          const message = typeof error.message === 'string' && error.message !== '' ? error.message : undefined;
          if (message !== undefined) return code === undefined ? message : `${code}: ${message}`;
        }
        return String(error);
      };

      /**
       * Load the host model catalog. On DSH 0.2.3+ the catalog lives in the
       * session-independent `remote.models` namespace; before that it was
       * `remote.session.modelCatalog()`, kept for DSH 0.1.x and 0.2.0–0.2.2.
       * The modern spelling wins whenever its namespace is mounted.
       */
      const fromPlatformCatalog = async () => {
        const modern = platformCatalogRemote
          ?? (ctx.remote?.models !== undefined && typeof ctx.remote.models.catalog === 'function'
            ? ctx.remote.models : undefined);
        if (modern !== undefined) {
          try {
            const response = await modern.catalog();
            if (response?.ok === true) {
              const value = response.value ?? {};
              return {
                groups: Array.isArray(value.groups) ? value.groups : [],
                failures: Array.isArray(value.failures) ? value.failures : [],
              };
            }
            return { error: remoteFailureText(response?.error, 'the models catalog refused the request') };
          } catch (error) {
            return { error: error?.message ?? String(error) };
          }
        }
        const legacy = ctx.remote?.session;
        if (legacy !== undefined && typeof legacy.modelCatalog === 'function') {
          try {
            const response = await withTimeout(legacy.modelCatalog(), SESSION_CATALOG_TIMEOUT_MS);
            if (response === undefined) return { timedOut: true };
            if (response.ok) {
              const value = response.value ?? {};
              return {
                groups: Array.isArray(value.groups) ? value.groups : [],
                failures: Array.isArray(value.failures) ? value.failures : [],
              };
            }
            return { error: response.error === undefined ? 'refused without a reason' : String(response.error) };
          } catch (error) {
            return { error: error?.message ?? String(error) };
          }
        }
        return { error: 'this host exposes no model catalog API' };
      };

      const fromLlmDirectory = async () => {
        try {
          return await loadCatalogFromLlm();
        } catch (error) {
          return { groups: [], failures: [], error: error?.message ?? String(error) };
        }
      };

      const loadCatalog = async () => {
        const mine = ++generation;
        // Keep the previous options while a reload is in flight. A save calls
        // loadCatalog(); emptying the pickers in between would drop the
        // selected model and the editor note for a frame on every write.
        publish({
          status: 'loading',
          groups: Array.isArray(catalog.groups) ? catalog.groups : [],
          failures: Array.isArray(catalog.failures) ? catalog.failures : [],
          error: undefined,
        });

        const directoryPromise = fromLlmDirectory().then((directory) => {
          if (mine !== generation) return;
          directoryGroups = Array.isArray(directory.groups) ? directory.groups : [];
          // The directory only adds layouts and modality hints. Repaint when the
          // authoritative catalog is already showing so the check panel picks
          // them up, but never let the directory replace the option list.
          if (catalog.status === 'ready') publish({ ...catalog });
        });

        const platform = await fromPlatformCatalog();
        if (mine !== generation) return;
        if (platform.timedOut === true) {
          publish({
            status: 'error',
            groups: [],
            failures: [],
            error: `the model catalog timed out after ${SESSION_CATALOG_TIMEOUT_MS}ms (no session open?)`,
          });
          return;
        }
        if (platform.error !== undefined) {
          publish({
            status: 'error',
            groups: [],
            failures: [],
            error: `the model catalog could not be read — ${platform.error}`,
          });
          return;
        }
        publish({
          status: 'ready',
          groups: Array.isArray(platform.groups) ? platform.groups : [],
          failures: Array.isArray(platform.failures) ? platform.failures : [],
          error: undefined,
        });
      };

      // A client half that throws while applying leaves the card unregistered,
      // so every optional collaborator is probed and reported rather than
      // trusted. Mirrors the host half's never-throw discipline.
      void safely('initial catalog load', () => loadCatalog());
      // `remote.models` did not exist before DSH 0.2.3-alpha.3. Waiting on it in
      // the top-level `inject` would park this whole client half on older hosts,
      // so acquire it optionally: reload the moment it mounts, and keep the
      // legacy `remote.session` spelling working until then.
      safely('models catalog remote', () => ctx.inject(['remote.models'], (scoped) => {
        const models = scoped?.remote?.models;
        if (models !== undefined && typeof models.catalog === 'function') {
          platformCatalogRemote = models;
          void loadCatalog();
        }
      }));
      safely('adapter updates', () => use(() => ctx.remote.$on('llm/adapters-updated', () => void loadCatalog()), 'model-manager: adapter updates'));
      safely('settings updates', () => use(() => ctx.remote.$on('settings/document-updated', () => void loadCatalog()), 'model-manager: settings updates'));

      // -- update check --------------------------------------------------------
      // The host half checks on its own schedule (log line + model_manager tool
      // action "update"); the browser cannot read that state, so this half runs
      // the same comparison itself: one packument fetch per page load, plus one
      // per settings save (the registry URL is row config) and per manual
      // re-check. Offline or CORS-blocked deployments simply see no banner —
      // the host log and the tool action still report the update.
      const updateListeners = new Set();
      const updateStore = { status: 'idle' };
      const publishUpdate = (patch) => {
        Object.assign(updateStore, patch, { at: Date.now() });
        for (const listener of [...updateListeners]) {
          try {
            listener();
          } catch {
            /* a broken subscriber must not break the others */
          }
        }
      };
      const subscribeUpdate = (listener) => {
        updateListeners.add(listener);
        return () => updateListeners.delete(listener);
      };
      const getUpdateSnapshot = () => updateStore;

      /** The registry URL from the row config, when the form is bound. */
      const registryFromForm = () => {
        try {
          const snapshot = settingsGetSnapshot();
          const registry = snapshot?.value?.update?.registry;
          return typeof registry === 'string' && registry.trim() !== ''
            ? registry.trim().replace(/\/+$/, '') : undefined;
        } catch {
          return undefined;
        }
      };

      /** Semver-shaped comparison, mirroring the host half's rules. */
      const compareClientVersions = (a, b) => {
        const parse = (input) => {
          const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(input ?? '').trim());
          return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ''];
        };
        const left = parse(a);
        const right = parse(b);
        if (left === undefined || right === undefined) return undefined;
        for (let index = 0; index < 3; index += 1) {
          if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
        }
        // A release sorts above any prerelease; prerelease identifiers compare
        // numerically when both are numeric, else in ASCII order.
        const lp = left[3] === '' ? [] : left[3].split('.');
        const rp = right[3] === '' ? [] : right[3].split('.');
        if (lp.length === 0 && rp.length === 0) return 0;
        if (lp.length === 0) return 1;
        if (rp.length === 0) return -1;
        for (let index = 0; index < lp.length || index < rp.length; index += 1) {
          const x = lp[index];
          const y = rp[index];
          if (x === undefined) return -1;
          if (y === undefined) return 1;
          const xn = /^\d+$/.test(x);
          const yn = /^\d+$/.test(y);
          if (xn && yn) {
            if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
          } else if (xn) return -1;
          else if (yn) return 1;
          else if (x !== y) return x < y ? -1 : 1;
        }
        return 0;
      };

      const checkUpdates = async () => {
        // Browser-only on purpose: a module test (or any non-page host) has no
        // window.location, and firing a real registry fetch from a test would
        // make the suite depend on the network.
        if (typeof window === 'undefined' || window.location === undefined) return;
        if (typeof fetch !== 'function') return;
        publishUpdate({ status: 'checking' });
        try {
          const registry = registryFromForm() ?? UPDATE_REGISTRY_DEFAULT;
          const signal = typeof AbortSignal?.timeout === 'function'
            ? AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS) : undefined;
          const response = await fetch(`${registry}/${UPDATE_PACKAGE_PATH}`, {
            headers: { accept: 'application/vnd.npm.install-v1+json' },
            ...(signal === undefined ? {} : { signal }),
          });
          if (response?.ok !== true) throw new Error(`HTTP ${response?.status ?? '(no status)'}`);
          const packument = await response.json();
          const latest = packument?.['dist-tags']?.latest;
          if (typeof latest !== 'string' || latest === '') throw new Error('no dist-tags.latest');
          const order = compareClientVersions(latest, VERSION);
          if (order === undefined) throw new Error(`unparseable version pair "${latest}" / "${VERSION}"`);
          if (order > 0) publishUpdate({ status: 'available', latest, current: VERSION, registry });
          else publishUpdate({ status: 'ok', latest, current: VERSION, registry });
        } catch (error) {
          publishUpdate({ status: 'error', reason: error?.message ?? String(error) });
        }
      };
      safely('settings updates (update re-check)', () => use(() => ctx.remote.$on('settings/document-updated', () => void checkUpdates()), 'model-manager: settings update re-check'));

      // -- lookups ------------------------------------------------------------
      const modelIn = (provider, model) => {
        for (const group of catalog.groups) {
          if (group?.id !== provider) continue;
          for (const entry of group.models ?? []) if (entry?.id === model) return entry;
        }
        return undefined;
      };
      const effortsFor = (route) => {
        const entry = route === undefined ? undefined : modelIn(route.provider, route.model);
        const efforts = entry?.reasoning?.efforts;
        return Array.isArray(efforts) ? efforts : [];
      };
      const catalogue = () => catalog.groups.filter((g) => isObject(g) && Array.isArray(g.models));

      // -- model check: layout and provider-form plumbing ----------------------
      /**
       * Which settings layout a provider namespace uses. Only two layouts are
       * known to carry an input-modality field this card may write; anything
       * else is read-only on purpose — guessing a field name would write a
       * setting the adapter does not read, which looks saved but changes nothing.
       */
      const LAYOUT_BY_NS = { 'llm-pi-ai': 'pi-ai', 'llm-deepseek': 'deepseek' };
      const layoutOf = (ns) => typeof ns === 'string'
        && Object.prototype.hasOwnProperty.call(LAYOUT_BY_NS, ns) ? LAYOUT_BY_NS[ns] : 'unknown';

      /** Navigate a plain snapshot object the way `schema.getPath` would. */
      const readPathValue = (root, path) => {
        if (!Array.isArray(path) || path.length === 0) return undefined;
        let cursor = root;
        for (const segment of path) {
          if (cursor === null || typeof cursor !== 'object') return undefined;
          cursor = cursor[String(segment)];
        }
        return cursor;
      };

      /**
       * The provider's directory entry: namespace plus the path from that
       * namespace's section root to the provider profile. Directory groups win
       * when both catalog sources are present, because the session catalog does
       * not carry either field.
       *
       * A config-declared pi-ai provider (a custom gateway typed by hand) has
       * NO installed catalog, so the llm discovery refuses it — it never lands
       * in `directoryGroups` even though it is fully configured and editable.
       * The final fallback probes the known namespaces' own settings forms:
       * when `llm-pi-ai`'s snapshot carries `providers.<id>`, that IS the
       * provider profile, so the namespace and write path are exact. The probe
       * is synchronous (a live snapshot read), so it also works before the
       * form subscription has produced its first render.
       */
      const layoutFor = (provider) => {
        const fromDirectory = directoryGroups.find((group) => isObject(group) && group.id === provider);
        const fromCatalog = catalogue().find((group) => isObject(group) && group.id === provider);
        const pick = (field) => {
          const direct = fromDirectory?.[field];
          if (field === 'settingsNs') {
            return typeof direct === 'string' && direct !== ''
              ? direct
              : (typeof fromCatalog?.settingsNs === 'string' && fromCatalog.settingsNs !== '' ? fromCatalog.settingsNs : undefined);
          }
          return Array.isArray(direct) ? direct : (Array.isArray(fromCatalog?.settingsPath) ? fromCatalog.settingsPath : undefined);
        };
        const ns = pick('settingsNs');
        if (ns !== undefined) return { ns, path: pick('settingsPath'), layout: layoutOf(ns) };
        const probed = probeKnownNamespace(provider);
        if (probed !== undefined) return probed;
        return { ns: undefined, path: pick('settingsPath'), layout: 'unknown' };
      };

      /**
       * Resolve a config-declared provider through the settings namespaces
       * this card knows how to edit: `llm-pi-ai` stores every profile under
       * `providers.<id>`, so a present object IS a match. Reading the form
       * snapshot is safe outside React (it is a plain live read), and a form
       * that has not loaded yet simply yields nothing — the next render after
       * it lands re-probes.
       */
      const probeKnownNamespace = (provider) => {
        if (typeof provider !== 'string' || provider === '') return undefined;
        try {
          const store = providerFormFor('llm-pi-ai');
          const snapshot = typeof store.getSnapshot === 'function' ? store.getSnapshot() : undefined;
          const value = isObject(snapshot?.value) ? snapshot.value : undefined;
          const profile = readPathValue(value, ['providers', provider]);
          if (profile !== null && typeof profile === 'object' && !Array.isArray(profile)) {
            return { ns: 'llm-pi-ai', path: ['providers', provider], layout: 'pi-ai' };
          }
        } catch {
          /* a broken form read must not break the layout lookup */
        }
        return undefined;
      };

      /**
       * `configForms.get(ns)` for a provider namespace, bound once per namespace
       * so the subscription identities stay stable across renders. A miss is not
       * cached: the Host may serve a row's form a moment after the first render.
       */
      const EMPTY_FORM_STORE = {
        form: undefined,
        subscribe: () => () => {},
        getSnapshot: () => undefined,
      };
      const providerForms = new Map();
      let configFormsService;
      const providerFormFor = (ns) => {
        if (typeof ns !== 'string' || ns === '') return EMPTY_FORM_STORE;
        const cached = providerForms.get(ns);
        if (cached !== undefined) return cached;
        try {
          const form = typeof configFormsService?.get === 'function' ? configFormsService.get(ns) : undefined;
          if (form === undefined || form === null || typeof form !== 'object') return EMPTY_FORM_STORE;
          const store = {
            form,
            subscribe: typeof form.subscribe === 'function' ? form.subscribe.bind(form) : () => () => {},
            getSnapshot: typeof form.getSnapshot === 'function' ? form.getSnapshot.bind(form) : () => undefined,
          };
          providerForms.set(ns, store);
          return store;
        } catch (error) {
          console.warn(`[model-manager] provider settings form "${ns}": ${error?.message ?? error}`);
          return EMPTY_FORM_STORE;
        }
      };

      /** The modality field each known layout reads, in canonical order. */
      const inputFieldOf = (layout) => (layout === 'deepseek' ? 'inputModalities' : 'input');
      const canonicalModalities = (list) => ['text', 'image']
        .filter((modality) => Array.isArray(list) && list.includes(modality));

      /**
       * The exact write operations for a new modality list, per layout and per
       * target kind. An override is always written as ONE object-level set, so a
       * second operation cannot race it into a half-written override object.
       */
      const modalityOps = (layout, settingsPath, model, target, next) => {
        const base = Array.isArray(settingsPath) ? settingsPath.slice() : [];
        const field = inputFieldOf(layout);
        if (target.kind === 'entry') {
          const entryPath = [...base, 'models', String(target.index)];
          const ops = [{ op: 'set', path: [...entryPath, field], value: next }];
          // Stock behaviour for llm-deepseek: an image budget without image input
          // fails validation, so removing the modality removes both budgets too.
          if (layout === 'deepseek' && !next.includes('image')) {
            ops.push({ op: 'unset', path: [...entryPath, 'imagePixelBudget'] });
            ops.push({ op: 'unset', path: [...entryPath, 'imageMaxBytes'] });
          }
          return ops;
        }
        return [{
          op: 'set',
          path: [...base, 'modelOverrides', model],
          value: layout === 'pi-ai' ? { input: next } : { inputModalities: next },
        }];
      };

      /** Input-modality hints for one catalog model, from the provider directory. */
      const directoryModalities = (provider, model) => {
        for (const group of directoryGroups) {
          if (!isObject(group) || group.id !== provider) continue;
          for (const entry of group.models ?? []) {
            if (isObject(entry) && entry.id === model && Array.isArray(entry.inputModalities)) {
              return entry.inputModalities;
            }
          }
        }
        return undefined;
      };

      /**
       * Provider groups for the check panel's select. The option set is exactly
       * the host model catalog — never the dormant provider directory. The
       * directory may only enrich an option the catalog already lists with its
       * input modalities, which the catalog does not carry.
       */
      const checkOptionGroups = () => {
        const out = [];
        for (const group of catalogue()) {
          if (!isObject(group) || typeof group.id !== 'string') continue;
          const models = (group.models ?? [])
            .filter((entry) => isObject(entry) && typeof entry.id === 'string')
            .map((entry) => {
              if (Array.isArray(entry.inputModalities)) return entry;
              const hints = directoryModalities(group.id, entry.id);
              return hints === undefined ? entry : { ...entry, inputModalities: hints };
            });
          if (models.length === 0) continue;
          out.push({ id: group.id, name: group.name, models });
        }
        return out;
      };

      /**
       * Default selection for the check panel.
       *
       * `routes[0]` of the catalog is not a safe default: its first group is
       * often a provider with no settings layout, and then the input editor
       * renders read-only with '—' placeholders on first paint. The user's own
       * configured routes do resolve, so they win — but only when the provider
       * resolves to a settings namespace; the first catalog model follows and
       * may be read-only. The dormant provider directory never supplies a model.
       *
       * `roles` is the plugin's own settings value (`{ main: { models: [...] } }`);
       * it is optional so a page that supplied no form still gets a section.
       */
      const defaultCheckRoute = (roles) => {
        const configured = isObject(roles) ? roles : {};
        for (const role of ROLES) {
          const route = firstRoute(configured[role]);
          if (route === undefined) continue;
          if (typeof route.provider !== 'string' || typeof route.model !== 'string') continue;
          const layout = layoutFor(route.provider);
          if (typeof layout.ns === 'string' && layout.ns !== '') {
            return { provider: route.provider, model: route.model };
          }
        }
        for (const group of catalogue()) {
          const entry = (group.models ?? []).find((candidate) => isObject(candidate) && typeof candidate.id === 'string');
          if (entry !== undefined) return { provider: group.id, model: entry.id };
        }
        return undefined;
      };

      /**
       * "Model check" section: the config-declared block, two real probes and the
       * input-modality editor. It needs neither the plugin's own form nor its
       * config, so the card renders it even on a page that supplied no form.
       * Every datum here is optional: the select degrades to empty, the editor to
       * a read-only notice, and nothing throws (a throw blanks the whole card).
       */
      const buildCheckSection = (roles, writePlugin) => {
        // Hooks first, unconditionally: a later guarded branch must not change
        // the hook sequence between renders.
        const [checkSel, setCheckSel] = React.useState('');
        const [checkResult, setCheckResult] = React.useState(null);
        const [textProbe, setTextProbe] = React.useState(null);
        const [imageProbe, setImageProbe] = React.useState(null);
        const [checkNote, setCheckNote] = React.useState(null);
        const [editorNote, setEditorNote] = React.useState(null);
        // The delete control arms on the first click and fires on the second,
        // so one accidental click cannot remove a model entry.
        const [deleteArmed, setDeleteArmed] = React.useState(false);

        const selected = parseKey(checkSel) ?? defaultCheckRoute(roles);
        const layoutInfo = selected === undefined ? { layout: 'unknown' } : layoutFor(selected.provider);
        const editableLayout = layoutInfo.layout !== 'unknown' && typeof layoutInfo.ns === 'string';
        const store = selected !== undefined && editableLayout ? providerFormFor(layoutInfo.ns) : EMPTY_FORM_STORE;
        // Subscribed even when there is no form, with a stable fallback pair: the
        // hook must run on every render for the reasons noted above.
        const providerSnapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
        // The agent default model (row `agent-default-model`, every field
        // volatile, so configForms serves it): deleting the route new sessions
        // start on would leave the harness with a dangling default, so the
        // delete control refuses it. Subscribed unconditionally with the same
        // stable-fallback discipline; an unserved namespace simply never
        // matches and deletion stays allowed.
        const defaultModelStore = providerFormFor('agent-default-model');
        const defaultModelSnapshot = React.useSyncExternalStore(
          defaultModelStore.subscribe, defaultModelStore.getSnapshot);
        const isDefaultModel = selected !== undefined
          && isObject(defaultModelSnapshot?.value)
          && defaultModelSnapshot.value.provider === selected.provider
          && defaultModelSnapshot.value.model === selected.model;

        const listText = (list) => (Array.isArray(list) && list.length > 0 ? list.join(', ') : '—');

        /** The host's config read: `declared` is authoritative; `modalities` is its deprecated alias. */
        const declared = !isObject(checkResult) ? undefined
          : isObject(checkResult.declared) ? checkResult.declared
            : Array.isArray(checkResult.modalities) ? { status: 'declared', modalities: checkResult.modalities }
              : undefined;

        const declaredInputsText = () => {
          if (declared === undefined) return '—';
          if (declared.status === 'declared') return listText(declared.modalities);
          if (declared.status === 'unknown') return t('checkSourceUnknown');
          if (declared.status === 'unresolved') {
            const detail = typeof declared.detail === 'string' && declared.detail !== '' ? ` — ${declared.detail}` : '';
            return `${t('probeReasonRouteUnresolved')}${detail}`;
          }
          return typeof declared.status === 'string' ? declared.status : '—';
        };

        /**
         * One probe result normalized for a row. `phase` drives the chip; on
         * `error` the host's detail is the LlmError code ("timeout", "empty
         * stream", …), which is exactly what the row should show.
         */
        const readProbe = (probe) => {
          if (!isObject(probe)) return undefined;
          const status = typeof probe.status === 'string' ? probe.status : 'skipped';
          if (status === 'ok') {
            return { phase: 'ok', latencyMs: Number.isFinite(probe.latencyMs) ? probe.latencyMs : undefined };
          }
          if (status === 'error') {
            return {
              phase: 'error',
              detail: typeof probe.detail === 'string' && probe.detail !== '' ? probe.detail : 'error',
            };
          }
          // The endpoint accepted the request but never counted the image in
          // its input — the gateway dropped it. Distinct from a refusal: the
          // route must not be treated as image-capable even though it answers.
          if (status === 'ignored') {
            return {
              phase: 'ignored',
              detail: typeof probe.detail === 'string' && probe.detail !== '' ? probe.detail : t('probeIgnored'),
            };
          }
          return {
            phase: 'skipped',
            reason: typeof probe.reason === 'string' ? probe.reason : undefined,
            detail: typeof probe.detail === 'string' ? probe.detail : undefined,
          };
        };

        const probeReasonText = (state) => {
          switch (state?.reason) {
            case 'image-not-enabled': return t('probeReasonImageNotEnabled');
            case 'no-attachments': return t('probeReasonNoAttachments');
            case 'route-unresolved': return t('probeReasonRouteUnresolved');
            default:
              return typeof state?.detail === 'string' && state.detail !== ''
                ? state.detail : t('probeSkipped');
          }
        };

        const probeChip = (state) => {
          if (state === null || state === undefined) return { style: S.notice, text: t('probeNotRun') };
          if (state.phase === 'running') return { style: S.notice, text: t('checkRunning') };
          if (state.phase === 'ok') {
            const latency = state.latencyMs === undefined ? '—' : String(state.latencyMs);
            return { style: S.ok, text: `${t('probeOk')}（${latency} ms）` };
          }
          if (state.phase === 'error') {
            return { style: S.error, text: `${t('probeFailed')}: ${state.detail ?? 'error'}` };
          }
          if (state.phase === 'ignored') {
            return { style: S.warn, text: `${t('probeIgnored')}: ${state.detail ?? ''}` };
          }
          return { style: S.notice, text: `${t('probeSkipped')}: ${probeReasonText(state)}` };
        };

        /**
         * One POST to the check route. `probes` omitted is the free config read;
         * with probes the host sends one real request per modality. Never throws:
         * the caller decides whether a failure belongs to its row or to the note.
         */
        const postCheck = async (probes) => {
          if (selected === undefined) return undefined;
          if (typeof fetch !== 'function') {
            setCheckNote({ kind: 'warn', text: t('checkNoRoute') });
            return undefined;
          }
          const payload = probes === undefined
            ? { provider: selected.provider, model: selected.model }
            : { provider: selected.provider, model: selected.model, probes };
          try {
            const response = await fetch(CHECK_ROUTE_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            });
            if (response === undefined || response === null || response.ok !== true) {
              let detail;
              try {
                const body = await response?.json?.();
                if (isObject(body) && typeof body.error === 'string' && body.error !== '') detail = body.error;
              } catch {
                /* the failure body was not JSON; fall back to the status */
              }
              const status = response?.status;
              return { error: detail ?? (status === 404 ? t('checkNoRoute') : `HTTP ${status ?? '(no status)'}`) };
            }
            let body;
            try {
              body = await response.json();
            } catch (error) {
              return { error: `unparseable response: ${error?.message ?? error}` };
            }
            return isObject(body) ? { body } : { error: 'unparseable response' };
          } catch (error) {
            return { error: error?.message ?? String(error) };
          }
        };

        /** One click, everything: a single request carries the declared
         * config AND both probes. The host runs the text ping as the image
         * probe's baseline anyway, so this is two one-token generations at
         * most (a text-only config may answer the image row through a direct
         * endpoint probe at no extra llm call). The response seeds the
         * declared block, both probe rows, and the model stays selected. */
        const runProbes = async () => {
          if (selected === undefined) return undefined;
          setCheckNote(null);
          if (typeof fetch !== 'function') {
            setCheckResult(null);
            setTextProbe(null);
            setImageProbe(null);
            setCheckNote({ kind: 'warn', text: t('checkNoRoute') });
            return undefined;
          }
          setTextProbe({ phase: 'running' });
          setImageProbe({ phase: 'running' });
          const answer = await postCheck({ text: true, image: true });
          if (answer === undefined) {
            setTextProbe(null);
            setImageProbe(null);
            return undefined;
          }
          if (answer.error !== undefined) {
            setTextProbe({ phase: 'error', detail: answer.error });
            setImageProbe(null);
            setCheckResult(null);
            setCheckNote({ kind: 'err', text: answer.error });
            return undefined;
          }
          const probes = isObject(answer.body?.probes) ? answer.body.probes : {};
          setTextProbe(readProbe(probes.text)
            ?? { phase: 'skipped', reason: undefined, detail: 'no probe in the response' });
          setImageProbe(readProbe(probes.image)
            ?? { phase: 'skipped', reason: undefined, detail: 'no probe in the response' });
          // The same response carries the declared block's facts; one round
          // trip renders everything.
          setCheckResult(isObject(answer.body) ? answer.body : null);
          return undefined;
        };

        // -- the input editor ---------------------------------------------------
        // Built before the rows so the probe section can consume what it needs:
        // whether image is live, and the single write path both the checkboxes
        // and the enable-and-probe flow use.
        const editorRows = [];
        let editor = {
          readable: false,
          current: [],
          savedArray: undefined,
        };
        try {
          if (selected === undefined) {
            // Nothing to edit until a model is advertised; the section itself
            // still renders so the control is not invisible on a cold catalog.
          } else if (!editableLayout) {
            editorRows.push(h('span', { key: 'readonly', style: S.warn }, t('checkInputReadOnly')));
            editorRows.push(h('span', { key: 'yaml', style: S.hint }, t('checkYamlHint', {
              ns: layoutInfo.ns ?? '—',
              path: Array.isArray(layoutInfo.path) ? JSON.stringify(layoutInfo.path) : '—',
            })));
          } else if (store.form === undefined || providerSnapshot === undefined
            || providerSnapshot.status !== 'ready' || providerSnapshot.writable === false) {
            editorRows.push(h('span', { key: 'readonly', style: S.notice }, t('checkInputReadOnly')));
          } else {
            const profile = readPathValue(providerSnapshot.value, layoutInfo.path);
            const models = isObject(profile) && Array.isArray(profile.models) ? profile.models : [];
            const index = models.findIndex((entry) => isObject(entry) && entry.id === selected.model);
            // pi-ai refuses a `models` list and `modelOverrides` together, so a
            // model missing from an explicit list has no legal write target.
            const overridesLegal = layoutInfo.layout === 'deepseek' || models.length === 0;
            const target = !isObject(profile) ? undefined
              : index >= 0 ? { kind: 'entry', index }
                : overridesLegal ? { kind: 'overrides' } : undefined;
            if (target === undefined) {
              editorRows.push(h('span', { key: 'readonly', style: S.notice }, t('checkInputReadOnly')));
            } else {
              const field = inputFieldOf(layoutInfo.layout);
              const overrides = isObject(profile.modelOverrides) ? profile.modelOverrides : {};
              const savedRaw = target.kind === 'entry'
                ? models[target.index]?.[field]
                : (isObject(overrides[selected.model]) ? overrides[selected.model][field] : undefined);
              const savedArray = Array.isArray(savedRaw) ? savedRaw : undefined;
              const saved = Array.isArray(savedRaw) ? canonicalModalities(savedRaw) : [];
              const effectiveRaw = modelIn(selected.provider, selected.model)?.inputModalities;
              const effective = Array.isArray(effectiveRaw) ? canonicalModalities(effectiveRaw) : [];
              // An omitted field inherits the provider default, which every
              // supported adapter documents as text-only — so toggling image on
              // must produce [text, image], not [image].
              const current = saved.length > 0 ? saved : (effective.length > 0 ? effective : ['text']);
              const base = Array.isArray(layoutInfo.path) ? layoutInfo.path : [];
              const entryPath = target.kind === 'entry' ? [...base, 'models', String(target.index)] : undefined;

              /** The one write path: checkboxes and inherit both use it. */
              const saveInput = async (ops) => {
                setEditorNote(null);
                try {
                  const accepted = await store.form.mutate(ops, providerSnapshot.revision);
                  setEditorNote(accepted
                    ? { kind: 'ok', text: t('checkSavedFile') }
                    : { kind: 'err', text: t('refused') });
                  if (accepted) void loadCatalog();
                  return accepted === true;
                } catch (error) {
                  setEditorNote({ kind: 'err', text: error?.message ?? String(error) });
                  return false;
                }
              };

              /**
               * Remove this model from the provider's models list entirely.
               *
               * The op is an `unset` of the array index, which the settings
               * domain SPLICES out (verified against dsh-settings' applyPathOp),
               * so the entry disappears from `cordis.patch.yml` and — once the
               * catalog reloads — from every model option that reads it: the
               * check select, the role pickers, the stock Models page.
               *
               * A model still referenced by a role would otherwise survive as
               * a "(not in catalog)" ghost in that role's options, so the same
               * flow rewrites every referencing role's list without it. That
               * write goes through the card's own form (`writePlugin`, the
               * exact path the role editors use) and is skipped when no plugin
               * form exists — with no form there are no roles to clean either.
               */
              const deleteModel = async () => {
                setDeleteArmed(false);
                setEditorNote(null);
                if (target.kind !== 'entry') return undefined;
                // The disabled control normally prevents this; the guard keeps
                // a forced call (tests, stale closure) from stranding the
                // default route new sessions start on.
                if (isDefaultModel === true) return undefined;
                const accepted = await saveInput([{ op: 'unset', path: entryPath }]);
                if (accepted !== true) return undefined;
                let cleaned = 0;
                if (typeof writePlugin === 'function' && isObject(roles)) {
                  for (const role of ROLES) {
                    const list = Array.isArray(roles[role]?.models) ? roles[role].models : [];
                    const kept = list.filter((route) => route === null || typeof route !== 'object'
                      || route.provider !== selected.provider || route.model !== selected.model);
                    if (kept.length === list.length) continue;
                    try {
                      await writePlugin([{ op: 'set', path: ['roles', role, 'models'], value: kept }]);
                      cleaned += 1;
                    } catch (error) {
                      try {
                        console.warn(`[model-manager] role cleanup after delete: ${error?.message ?? error}`);
                      } catch { /* best effort */ }
                    }
                  }
                }
                setEditorNote({ kind: 'ok', text: t('checkDeleted', { count: cleaned }) });
                void loadCatalog();
                // The selection pointed at a model that no longer exists: drop
                // it so every option list re-derives without the entry.
                setCheckSel('');
                setCheckResult(null);
                setTextProbe(null);
                setImageProbe(null);
                setCheckNote(null);
                return undefined;
              };

              const toggle = (modality, checked) => {
                let next = current.slice();
                if (checked === true) {
                  if (!next.includes(modality)) next.push(modality);
                } else {
                  next = next.filter((item) => item !== modality);
                }
                const canonical = canonicalModalities(next);
                // The supported layouts reject an empty list (min(1)), so the
                // last checked box stays checked rather than clearing the field.
                if (canonical.length === 0) return undefined;
                return saveInput(modalityOps(layoutInfo.layout, layoutInfo.path, selected.model, target, canonical));
              };
              const checkbox = (modality, list) => {
                const checked = list.includes(modality);
                const disabled = checked && list.length === 1;
                const label = t(modality === 'image' ? 'checkInputImage' : 'checkInputText');
                return h('label', { key: modality, style: S.toggleRow },
                  h('input', {
                    type: 'checkbox',
                    style: S.checkbox,
                    checked,
                    disabled,
                    'aria-label': label,
                    onChange: (event) => toggle(modality, event.target.checked === true),
                  }),
                  h('span', { style: S.notice }, label));
              };

              editor = {
                readable: true,
                current,
                savedArray,
              };

              // The saved value is what the config file holds; an omitted field
              // inherits the provider default, which is worth saying explicitly —
              // and the effective row below is what DSH actually sends.
              editorRows.push(h('span', { key: 'saved', style: S.notice },
                savedArray === undefined
                  ? t('checkSavedInherited', { modalities: listText(effective) })
                  : `${t('current')}: ${saved.join(', ')}`));
              editorRows.push(h('span', { key: 'effective', style: S.notice },
                `${t('checkModalities')}: ${listText(effective)}`));
              editorRows.push(h('div', { key: 'boxes', style: S.controls },
                checkbox('text', current), checkbox('image', current)));
              editorRows.push(h('span', { key: 'savedHint', style: S.hint }, t('checkSavedHint')));
              if (layoutInfo.layout === 'pi-ai' && target.kind === 'entry') {
                editorRows.push(h('button', {
                  type: 'button',
                  key: 'inherit',
                  style: S.updateRecheck,
                  disabled: savedArray === undefined,
                  onClick: () => saveInput([{ op: 'unset', path: [...entryPath, 'input'] }]),
                }, t('checkInputInherit')));
              }
              // Deleting a model entry is the one destructive write in the
              // card, so it arms first: the label itself is the confirmation
              // step, and any selection change disarms it again. The agent
              // default model is refused outright — the notice says what it is
              // instead of letting the delete strand new sessions.
              if (target.kind === 'entry') {
                editorRows.push(h('button', {
                  type: 'button',
                  key: 'delete',
                  style: S.updateRecheck,
                  disabled: isDefaultModel === true,
                  'aria-label': deleteArmed === true ? t('checkDeleteConfirm') : t('checkDeleteModel'),
                  onClick: () => (deleteArmed === true ? deleteModel() : setDeleteArmed(true)),
                }, deleteArmed === true ? t('checkDeleteConfirm') : t('checkDeleteModel')));
                if (isDefaultModel === true) {
                  editorRows.push(h('span', { key: 'default-note', style: S.hint }, t('checkDeleteDefault')));
                }
              }
              if (editorNote !== null) {
                editorRows.push(h('span', { key: 'note', style: editorNote.kind === 'ok' ? S.ok : S.error },
                  editorNote.text));
              }
            }
          }
        } catch (error) {
          try {
            console.warn(`[model-manager] input editor: ${error?.message ?? error}`);
          } catch {
            /* logging is best-effort */
          }
          editorRows.length = 0;
          editorRows.push(h('span', { key: 'readonly', style: S.warn }, t('checkInputReadOnly')));
        }

        // -- option list --------------------------------------------------------
        const optionNodes = checkOptionGroups().map((group) => h('optgroup', {
          key: group.id,
          label: group.name ?? group.id,
        }, ...group.models.map((entry) => {
          const modalities = Array.isArray(entry.inputModalities) && entry.inputModalities.length > 0
            ? entry.inputModalities.join(',') : undefined;
          const label = modalities === undefined
            ? (typeof entry.name === 'string' && entry.name !== entry.id ? `${entry.name} — ${entry.id}` : entry.id)
            : `${entry.id} · ${modalities}`;
          return h('option', { key: routeKey(group.id, entry.id), value: routeKey(group.id, entry.id) }, label);
        })));

        // -- config-declared block ---------------------------------------------
        const declaredRows = [];
        if (isObject(checkResult)) {
          declaredRows.push(h('span', { key: 'registered', style: S.notice },
            `${t('checkRegistered')}: ${checkResult.registered === true ? '✓' : '✗'}`));
          declaredRows.push(h('span', { key: 'advertised', style: S.notice },
            `${t('checkAdvertised')}: ${checkResult.advertised === true ? '✓' : '✗'}`));
          declaredRows.push(h('span', { key: 'inputs', style: S.notice },
            `${t('checkDeclaredInputs')}: ${declaredInputsText()}`));
          // Where the declared value comes from is read from the provider's own
          // form, independently of the check response: a per-model entry often
          // carries no field and simply inherits the provider default.
          const sourceKey = editor.readable !== true
            ? (declared?.status === 'unknown' ? 'checkSourceUnknown'
              : declared?.status === 'unresolved' ? 'probeReasonRouteUnresolved' : 'checkSourceDefault')
            : Array.isArray(editor.savedArray) ? 'checkSourceEntry'
              : declared?.status === 'unknown' ? 'checkSourceUnknown' : 'checkSourceDefault';
          declaredRows.push(h('span', { key: 'source', style: S.hint },
            t('checkDeclaredSource', { source: t(sourceKey) })));
          declaredRows.push(h('div', { key: 'note', style: S.warn }, t('checkConfigOnlyNote')));
        }

        // -- probe block --------------------------------------------------------
        const textChip = probeChip(textProbe);
        const imageChip = probeChip(imageProbe);
        // Detection is detection: the ONE button beside the model select runs
        // both probes, and the section never writes config — enabling image
        // input happens in the editor below. The rows show whatever the host
        // answered, including a direct endpoint verdict for a text-only config.
        const probeRows = [
          h('div', { key: 'text', style: S.controls },
            h('span', { style: S.label }, t('checkInputText')),
            h('span', { style: textChip.style }, textChip.text)),
          h('div', { key: 'image', style: S.controls },
            h('span', { style: S.label }, t('checkInputImage')),
            h('span', { style: imageChip.style }, imageChip.text)),
        ];

        const selectedKey = selected === undefined ? '' : routeKey(selected.provider, selected.model);
        return h('div', {
          key: 'model-check',
          role: 'group',
          'aria-label': t('checkTitle'),
          style: S.root,
        },
        // No inner title: the collapsible section header above carries it.
        h('span', { style: S.hint }, t('checkSelect')),
        h('div', { style: S.controls },
          h('select', {
            style: S.select,
            value: selectedKey,
            'aria-label': t('checkSelect'),
            onChange: (event) => {
              setCheckSel(event.target.value);
              setCheckResult(null);
              setTextProbe(null);
              setImageProbe(null);
              setCheckNote(null);
              setEditorNote(null);
              setDeleteArmed(false);
            },
          },
          h('option', { key: '', value: '' }, t('checkSelect')),
          ...optionNodes),
          // 实测 lives directly beside the model it tests; the old separate
          // "check" button is gone — its facts ride along in the probe
          // response, and the current config is already displayed below.
          h('button', {
            type: 'button',
            key: 'probe-run',
            style: S.updateRecheck,
            disabled: selected === undefined
              || textProbe?.phase === 'running' || imageProbe?.phase === 'running',
            'aria-label': t('probeRun'),
            onClick: () => runProbes(),
          }, t('probeRun'))),
        // One cost hint in the whole section.
        h('span', { style: S.hint }, t('checkFreeHint')),
        checkNote === null ? null : h('div', { style: checkNote.kind === 'warn' ? S.warn : S.error }, checkNote.text),
        declaredRows.length === 0 ? null : h('div', { style: S.row, 'aria-label': t('checkDeclaredTitle') },
          h('span', { style: S.label }, t('checkDeclaredTitle')),
          ...declaredRows),
        h('div', { style: S.row, 'aria-label': t('probeSection') },
          h('span', { style: S.label }, t('probeSection')),
          ...probeRows),
        h('div', { style: S.row, 'aria-label': t('checkInputEditor') },
          h('span', { style: S.label }, t('checkInputEditor')),
          ...editorRows));
      };

      // -- card ---------------------------------------------------------------
      /**
       * Shared per-namespace form, for surfaces that are handed no `form` prop.
       *
       * The Plugins configuration slots pass a `form`; the Settings page slots
       * do not, so that page reads and writes the same namespace through
       * `ctx.configForms`, whose snapshot has the same `{ value, revision,
       * writable, status }` shape and whose `mutate` takes the same operations.
       * Assigned once, inside the `configForms` injection scope below, so the
       * store subscription identities stay stable across renders.
       */
      let settingsForm;
      let settingsSubscribe = () => () => {};
      let settingsGetSnapshot = () => undefined;

      function Card(props) {
        const state = React.useSyncExternalStore(subscribe, getSnapshot);
        const shared = React.useSyncExternalStore(settingsSubscribe, settingsGetSnapshot);
        const update = React.useSyncExternalStore(subscribeUpdate, getUpdateSnapshot, getUpdateSnapshot);
        const [status, setStatus] = React.useState(null);
        // The three collapsible sections: 模型配置 / 使用方式 / 模型检查.
        // Collapsed by default — the card reads as a compact overview, and
        // each header unfolds exactly the group the user came for.
        const [openSections, setOpenSections] = React.useState({
          config: false, usage: false, check: false,
        });

        /**
         * One collapsible section: a full-width header button (chevron +
         * title + optional hint) that toggles the body. The header carries
         * `aria-expanded`, and the body renders only while open — a folded
         * section removes its controls from the tree entirely, so nothing
         * inside needs to know it is hidden.
         */
        const collapsible = (key, titleKey, hintKey, children) => {
          const open = openSections[key] === true;
          return h('div', { key: `section-${key}` }, [
            h('button', {
              type: 'button',
              key: 'head',
              style: S.sectionHead,
              'aria-label': t(titleKey),
              'aria-expanded': open,
              onClick: () => setOpenSections((current) => ({
                ...current,
                [key]: current[key] !== true,
              })),
            },
            h('span', { key: 'chevron', style: S.sectionChevron, 'aria-hidden': true },
              open === true ? '▾' : '▸'),
            h('span', { key: 'title' }, t(titleKey))),
            ...(open === true
              ? [hintKey === undefined ? null : h('span', { key: 'hint', style: S.sectionHint }, t(hintKey))]
                .filter(Boolean)
                .concat(children)
              : []),
          ]);
        };
        const view = props?.view;
        const form = props?.form ?? settingsForm;
        const snapshot = props?.form?.state ?? shared;
        const value = isObject(snapshot?.value) ? snapshot.value : {};
        const roles = isObject(value.roles) ? value.roles : {};
        const mode = isObject(value.strategy) && typeof value.strategy.mode === 'string' ? value.strategy.mode : 'hybrid';
        const pick = value.pick === 'round-robin' ? 'round-robin' : 'first';
        const autoDelegate = isObject(value.strategy) && DELEGATION_LEVELS.includes(value.strategy.autoDelegate)
          ? value.strategy.autoDelegate : 'balanced';

        const summary = () => {
          const parts = ROLES
            .map((role) => {
              const route = firstRoute(roles[role]);
              return route ? `${t(roleKeyFor(role))}: ${route.model}` : undefined;
            })
            .filter(Boolean);
          return parts.length > 0 ? parts.join(' · ') : t('summaryEmpty');
        };

        // Built before the early returns on purpose: the section needs neither the
        // plugin's own form nor its config, and keeping the hook sequence
        // unconditional is what lets it render on a page that supplied no form.
        // `write` is passed in for the delete flow's role cleanup: it is the
        // SAME write path the role editors use, so a deleted model leaves no
        // "(not in catalog)" ghost behind in any role's model options.
        const write = async (ops) => {
          setStatus(null);
          try {
            const accepted = await form.mutate(ops, snapshot.revision);
            setStatus(accepted ? { kind: 'ok', text: t('saved') } : { kind: 'err', text: t('refused') });
          } catch (error) {
            setStatus({ kind: 'err', text: error?.message ?? String(error) });
          }
        };
        let checkSection = null;
        try {
          checkSection = buildCheckSection(roles, write);
        } catch (error) {
          try {
            console.warn(`[model-manager] model check section: ${error?.message ?? error}`);
          } catch {
            /* logging is best-effort */
          }
          checkSection = h('div', {
            style: S.row,
            'aria-label': t('checkTitle'),
          }, h('span', { style: S.label }, t('checkTitle')));
        }

        if (view === 'summary') {
          // The row-list render passes no `form`, so there is nothing to
          // summarise; render nothing and let the row's own description stand
          // rather than claiming no roles are configured.
          if (snapshot === undefined) return null;
          return h('span', { style: S.summary }, summary());
        }
        if (snapshot === undefined) {
          // A page render without a form cannot read or write the roles, but the
          // model check does not depend on them: the warning and the section
          // both render, so a configForms timing problem cannot hide the check.
          return h('div', { style: S.root },
            h('div', { key: 'noform', style: S.warn }, t('noForm')),
            collapsible('check', 'checkTitle', undefined, [checkSection]));
        }
        if (snapshot.status === 'unavailable') {
          return h('div', { style: S.root },
            h('div', { key: 'unavailable', style: S.warn }, t('unavailable')),
            collapsible('check', 'checkTitle', undefined, [checkSection]));
        }

        const ready = snapshot.status === 'ready' && snapshot.writable !== false;

        /** The role's configured routes, normalized and order-preserving. */
        const roleModels = (role) => {
          const holder = roles[role];
          const list = holder !== null && typeof holder === 'object' && Array.isArray(holder.models)
            ? holder.models : [];
          return list.filter((route) => route !== null && typeof route === 'object'
            && typeof route.provider === 'string' && typeof route.model === 'string');
        };
        // Every edit rewrites the whole list in one atomic operation, so order,
        // removals and effort changes cannot interleave into a partial state.
        const saveModels = (role, next) => write([{ op: 'set', path: ['roles', role, 'models'], value: next }]);

        /** Catalog models as grouped options, minus every key in `exclude`. */
        const modelOptions = (exclude) => {
          const out = [];
          for (const group of catalogue()) {
            const options = (group.models ?? [])
              .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
              .filter((entry) => !exclude.has(routeKey(group.id, entry.id)))
              .map((entry) => h('option', {
                key: routeKey(group.id, entry.id),
                value: routeKey(group.id, entry.id),
              }, entry.name && entry.name !== entry.id ? `${entry.name} — ${entry.id}` : entry.id));
            if (options.length > 0) out.push(h('optgroup', { key: group.id, label: group.name ?? group.id }, ...options));
          }
          return out;
        };

        const row = (role) => {
          const models = roleModels(role);
          const used = new Set(models.map((route) => routeKey(route.provider, route.model)));

          // Every control of one role's editor is a child of a single grid, so the
          // column tracks — index, model, effort, actions — line up across rows by
          // construction instead of by luck.
          const cells = [];
          models.forEach((route, index) => {
            const key = routeKey(route.provider, route.model);
            const known = catalogue().some((group) => group.id === route.provider
              && (group.models ?? []).some((entry) => entry?.id === route.model));
            // A role's chain holds each model once. Offer every catalog model
            // except the ones the OTHER rows already use, so editing a row can
            // never introduce a duplicate (the add affordance excludes them too).
            const others = new Set(models
              .filter((_, position) => position !== index)
              .map((entry) => routeKey(entry.provider, entry.model)));
            const options = modelOptions(others);
            // The row's own current value must stay selectable even when it is
            // missing from the catalog options: either the catalog no longer
            // advertises it, or another row already uses the same model (a
            // duplicate seeded by an older config or by YAML). Without this the
            // control would silently show a different value.
            if (!known || others.has(key)) options.push(h('option', { key: 'current', value: key },
              known ? `${route.provider}/${route.model}` : `${route.provider}/${route.model} (${t('notInCatalog')})`));

            cells.push(h('span', { key: `${key}#i`, style: S.cellIndex }, String(index + 1)));

            cells.push(h('select', {
              key: `${key}#m`,
              style: S.selectGrid,
              value: key,
              disabled: !ready,
              'aria-label': `${t(roleKeyFor(role))} ${index + 1}`,
              onChange: (event) => {
                const next = parseKey(event.target.value);
                if (next === undefined) return undefined;
                // Fail closed: refuse a pick another row already uses. The
                // options exclude it, so this only guards a stale render.
                const nextKey = routeKey(next.provider, next.model);
                if (models.some((entry, position) => position !== index
                  && routeKey(entry.provider, entry.model) === nextKey)) return undefined;
                const copy = models.slice();
                copy[index] = {
                  provider: next.provider,
                  model: next.model,
                  ...(typeof route.reasoningEffort === 'string' ? { reasoningEffort: route.reasoningEffort } : {}),
                };
                return saveModels(role, copy);
              },
            }, ...options));

            const efforts = effortsFor(route);
            // A row with no effort control still occupies the column, otherwise the
            // action buttons of every row beneath it would sit at a different x.
            cells.push(efforts.length === 0
              ? h('span', { key: `${key}#gap`, 'aria-hidden': true })
              : h('select', {
                key: `${key}#e`,
                style: { ...S.selectGrid, ...S.selectEffortGrid },
                value: typeof route.reasoningEffort === 'string' ? route.reasoningEffort : '',
                disabled: !ready,
                'aria-label': `${t(roleKeyFor(role))} ${index + 1} — ${t('effort')}`,
                onChange: (event) => {
                  const chosen = event.target.value;
                  const next = { provider: route.provider, model: route.model };
                  if (chosen !== '') next.reasoningEffort = chosen;
                  // Fail closed: never persist an exact duplicate of another row
                  // (same provider/model/effort). Effort variants of one model are
                  // distinct failover candidates, but two identical selections are
                  // not — the host would drop the second anyway.
                  if (models.some((entry, position) => position !== index
                    && entry.provider === next.provider && entry.model === next.model
                    && (entry.reasoningEffort ?? undefined) === (next.reasoningEffort ?? undefined))) return undefined;
                  const copy = models.slice();
                  copy[index] = next;
                  return saveModels(role, copy);
                },
              },
              h('option', { key: '', value: '' }, t('effortDefault')),
              ...efforts.map((effort) => h('option', { key: effort.id, value: effort.id },
                effort.name && effort.name !== effort.id ? `${effort.name} — ${effort.id}` : effort.id))));

            // Both actions always render; the first row's "move up" is disabled
            // rather than absent, so the column width never shifts while reordering
            // and the glyphs keep the row the same width in every locale.
            cells.push(h('span', { key: `${key}#a`, style: S.actions },
              h('button', {
                type: 'button',
                style: index === 0 ? { ...S.action, ...S.actionOff } : S.action,
                disabled: !ready || index === 0,
                'aria-label': `${t('moveUp')} ${index + 1}`,
                title: t('moveUp'),
                onClick: () => {
                  const copy = models.slice();
                  const [moved] = copy.splice(index, 1);
                  copy.splice(index - 1, 0, moved);
                  return saveModels(role, copy);
                },
              }, '↑'),
              h('button', {
                type: 'button',
                style: S.action,
                disabled: !ready,
                'aria-label': `${t('remove')} ${index + 1}`,
                title: t('remove'),
                onClick: () => saveModels(role, models.filter((_, position) => position !== index)),
              }, '×')));
          });

          // Add reads as an affordance, not as another configured model: dashed
          // border, no fill, muted text, and it spans the value columns.
          cells.push(h('select', {
            key: 'add',
            style: { ...S.selectGrid, ...S.selectAdd, ...S.cellSpan },
            value: '',
            disabled: !ready,
            'aria-label': `${t(roleKeyFor(role))} — ${t('addModel')}`,
            onChange: (event) => {
              const next = parseKey(event.target.value);
              if (next === undefined) return undefined;
              // Fail closed: the options already exclude used models; this guards
              // a stale render so the add affordance can never append a duplicate.
              if (used.has(routeKey(next.provider, next.model))) return undefined;
              return saveModels(role, [...models, { provider: next.provider, model: next.model }]);
            },
          },
          h('option', { key: '', value: '' }, t('addModel')),
          ...modelOptions(used)));

          return h('div', { key: role, style: S.row },
            h('label', { style: S.label }, t(roleKeyFor(role))),
            h('span', { style: S.hint }, t(hintKeyFor(role))),
            h('div', { style: S.entryGrid }, ...cells),
            models.length > 1 ? h('span', { key: 'oh', style: S.hint }, t('orderHint')) : null);
        };

        const modeControl = h('div', { style: S.row },
          h('label', { style: S.label }, t('mode')),
          h('div', { style: S.controls },
            h('select', {
              style: S.select,
              value: MODES.includes(mode) ? mode : 'hybrid',
              disabled: !ready,
              'aria-label': t('mode'),
              onChange: (event) => write([{ op: 'set', path: ['strategy', 'mode'], value: event.target.value }]),
            }, ...MODES.map((name) => h('option', { key: name, value: name }, t(modeKeyFor(name)))))));

        // One selection strategy for every role (since 0.2.0): the value is
        // top-level, and the per-role controls are gone by design.
        const pickControl = h('div', { style: S.row },
          h('label', { style: S.label }, t('pick')),
          h('div', { style: S.controls },
            h('select', {
              style: S.select,
              value: pick,
              disabled: !ready,
              'aria-label': t('pick'),
              onChange: (event) => write([{ op: 'set', path: ['pick'], value: event.target.value }]),
            },
            h('option', { key: 'first', value: 'first' }, t('pickFirst')),
            h('option', { key: 'rr', value: 'round-robin' }, t('pickRoundRobin')))),
          h('span', { style: S.hint }, t('pickHint')));

        // Auto-delegation level: the system-prompt policy that tells the
        // top-level agent to plan and dispatch subagents. Written the same way
        // as pick/mode, so a save applies live through the volatile namespace.
        const delegationControl = h('div', { style: S.row },
          h('label', { style: S.label }, t('delegation')),
          h('div', { style: S.controls },
            h('select', {
              style: S.select,
              value: DELEGATION_LEVELS.includes(autoDelegate) ? autoDelegate : 'balanced',
              disabled: !ready,
              'aria-label': t('delegation'),
              onChange: (event) => write([{ op: 'set', path: ['strategy', 'autoDelegate'], value: event.target.value }]),
            },
            h('option', { key: 'off', value: 'off' }, t('delegationOff')),
            h('option', { key: 'balanced', value: 'balanced' }, t('delegationBalanced')),
            h('option', { key: 'eager', value: 'eager' }, t('delegationEager')))),
          h('span', { style: S.hint }, t('delegationHint')));

        // The update banner renders from the client-side update store (one
        // packument fetch per page load), not from the form: the host runs its
        // own check, and the two agree because both compare against the same
        // registry packument.
        let updateBanner = null;
        if (update.status === 'available') {
          updateBanner = h('div', { key: 'update', style: S.updateBanner },
            h('div', { style: S.updateBannerHead }, t('updateTitle')),
            h('div', { style: S.updateBannerText }, t('updateBanner', { latest: update.latest, current: update.current })),
            h('div', { style: S.updateBannerText }, t('updateCommand')),
            h('button', {
              type: 'button',
              style: S.updateRecheck,
              onClick: () => void checkUpdates(),
            }, t('updateRecheck')));
        } else if (update.status === 'checking') {
          updateBanner = h('div', { key: 'update-checking', style: S.notice }, t('updateChecking'));
        } else if (update.status === 'error' && update.reason !== undefined) {
          updateBanner = h('div', { key: 'update-error', style: S.notice },
            t('updateFailed', { reason: update.reason }));
        }

        const notices = [];
        if (!ready && snapshot.status === 'ready') notices.push(h('div', { key: 'ro', style: S.notice }, t('readOnly')));
        if (state.status === 'loading') notices.push(h('div', { key: 'load', style: S.notice }, t('loading')));
        if (state.status === 'error') {
          notices.push(h('div', { key: 'err', style: S.error }, state.error ?? t('unavailable')));
        }
        if (state.status === 'ready' && catalogue().length === 0) {
          notices.push(h('div', { key: 'none', style: S.notice }, t('noModels')));
        }
        if (state.status === 'ready' && state.failures.length > 0) {
          notices.push(h('div', { key: 'fail', style: S.warn },
            `${t('providersFailed')} ${state.failures.map((f) => f?.name ?? f?.id ?? '?').join(', ')}`));
        }
        if (status !== null) {
          notices.push(h('div', {
            key: 'status',
            style: status.kind === 'ok' ? S.ok : S.error,
          }, status.text));
        }

        // Master switch. Off still records what each session ran on, so the
        // report stays useful; it only stops rewriting routes.
        const enableToggle = h('div', { style: S.row },
          h('label', { style: S.toggleRow },
            h('input', {
              type: 'checkbox',
              style: S.checkbox,
              checked: value.enabled !== false,
              disabled: !ready,
              'aria-label': t('enable'),
              onChange: (event) => write([{ op: 'set', path: ['enabled'], value: event.target.checked === true }]),
            }),
            h('span', { style: S.label }, t('enable'))),
          h('span', { style: S.hint }, t('enableHint')));

        return h('div', { style: S.root },
          updateBanner,
          h('p', { style: S.help }, t('help')),
          enableToggle,
          // The card is three collapsible sections: what models each role
          // uses (模型配置), how work is routed across them (使用方式), and
          // the independent endpoint check (模型检查).
          collapsible('config', 'sectionConfig', 'sectionConfigHint',
            ROLES.map((role) => row(role))),
          collapsible('usage', 'sectionUsage', 'sectionUsageHint',
            [pickControl, delegationControl, modeControl]),
          collapsible('check', 'checkTitle', undefined, [checkSection]),
          ...notices);
      }

      // One surface only, as requested: a page in the Settings panel
      // (`sidebar.settings` → `settings.section`). The Plugins page slots
      // (`plugins.item`, `plugins.row.config`) are deliberately not registered.
      //
      // Registered *unconditionally* on purpose. The shipped pattern gates a page
      // behind `configForms.whileServed([ns], …)`, but the Host only serves a
      // namespace when the row has a Config schema with volatile fields — so if
      // this plugin's optional schema dependency ever failed to resolve, that
      // gate would hide the page entirely and a packaging problem would look
      // exactly like a missing feature. The entry is therefore always reachable,
      // and the card itself reports why it cannot show values.
      // -- per-session model usage, rendered in the session header -------------
      // The host half folds `modelManagerUsage` out of the durable session log and
      // ships it as a wired projection, so this half only subscribes to a finished
      // value: no folding here, no polling, and the numbers survive a restart.
      function UsageView(props) {
        const face = props.face ?? null;
        const subscribe = React.useMemo(
          () => (face === null ? () => () => {} : (listener) => face.subscribe(listener)),
          [face],
        );
        const getSnapshot = React.useMemo(
          () => (face === null ? () => undefined : () => face.getSnapshot()),
          [face],
        );
        const value = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
        const [open, setOpen] = React.useState(false);
        const routes = Array.isArray(value?.routes) ? value.routes : [];
        if (routes.length === 0) return null;
        const total = routes.reduce((sum, route) => sum + (Number.isSafeInteger(route.totalTokens) ? route.totalTokens : 0), 0);
        const rows = [...routes].sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0));
        const head = [
          h('div', { key: 'h', style: S.usageHead }, [
            h('span', null, t('usageTitle')),
            h('span', null, formatTokens(total)),
          ]),
        ];
        for (const route of rows) {
          const label = `${route.provider}/${route.model}`;
          head.push(h('div', { key: label, style: S.usageRow }, [
            h('span', { style: S.usageName, title: label }, label),
            h('span', { style: S.usageValue }, formatTokens(route.totalTokens)),
            h('span', { style: S.usageBuckets }, [
              t('usageUncachedInput'), ' ', formatTokens(route.uncachedInputTokens),
              ' · ', t('usageOutput'), ' ', formatTokens(route.outputTokens),
              ...(route.cacheReadTokens > 0 ? [' · ', t('usageCacheRead'), ' ', formatTokens(route.cacheReadTokens)] : []),
              ...(route.cacheWriteTokens > 0 ? [' · ', t('usageCacheWrite'), ' ', formatTokens(route.cacheWriteTokens)] : []),
              ' · ', t('usageRequests', { count: route.requests }),
            ].join('')),
          ]));
        }
        head.push(h('div', { key: 'hint', style: S.usageEmpty }, t('usageHint')));
        return h('span', { style: S.usage }, [
          h('button', {
            type: 'button',
            style: S.usageButton,
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            onClick: () => setOpen((current) => !current),
          }, [            t('usageTitle'), ' ', formatTokens(total), ' · ', String(rows.length)],
          ),
          ...(open ? [h('div', { style: S.usagePanel, role: 'dialog', 'aria-label': t('usageTitle') }, head)] : []),
        ]);
      }

      safely('session usage surface', () => ctx.inject(['sessions'], (scoped) => {
        const sessions = scoped.sessions;
        if (sessions === undefined || typeof sessions.binding !== 'function') {
          console.warn('[model-manager] no sessions service; per-session model usage is unavailable');
          return undefined;
        }
        return ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'model-manager-usage',
          order: 60,
          locale: LOCALE_NS,
          inject: (sessionId) => {
            let face;
            try {
              face = sessions.binding(sessionId)?.session?.projections?.faceOf?.(USAGE_PROJECTION_KEY);
            } catch (error) {
              console.warn(`[model-manager] projection face unavailable: ${error?.message ?? error}`);
              face = undefined;
            }
            return { sessionId, face: face ?? null };
          },
        }, UsageView));
      }));

      // -- update-available chip, rendered in the session header ----------------
      // A persistent, visible prompt while an update is outstanding: the chip
      // sits next to the usage button and disappears the moment the banner's
      // store says "up to date". It reads the same client-side update store as
      // the settings banner, so the two never disagree.
      function UpdateChip() {
        const update = React.useSyncExternalStore(subscribeUpdate, getUpdateSnapshot, getUpdateSnapshot);
        const [open, setOpen] = React.useState(false);
        if (update?.status !== 'available') return null;
        return h('span', { style: S.usage }, [
          h('button', {
            type: 'button',
            style: S.usageButton,
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            title: t('updateChipHint'),
            onClick: () => setOpen((current) => !current),
          }, t('updateChip', { latest: update.latest })),
          ...(open ? [h('div', { style: S.usagePanel, role: 'dialog', 'aria-label': t('updateTitle') }, [
            h('div', { style: S.usageHead }, [h('span', null, t('updateTitle'))]),
            h('div', { key: 'line', style: S.usageEmpty },
              t('updateBanner', { latest: update.latest, current: update.current })),
            h('div', { key: 'cmd', style: S.usageEmpty }, t('updateCommand')),
          ])] : []),
        ]);
      }

      safely('session update surface', () => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'model-manager-update',
        order: 70,
        locale: LOCALE_NS,
      }, UpdateChip)));

      // -- session mode chip, rendered in the composer tool row -----------------
      // `/quicktask` and `/hardtask` latch a sticky per-session mode. The Host
      // owns both the latch (a durable `model-manager/mode` log event) and the
      // folded `modelManagerMode` projection; this half is only a reader plus
      // one command call — the same division of labour as the plan chip it sits
      // beside. Like the plan chip it is an EXIT control: it renders only while
      // a quick/hard mode is latched, its label is the mode the session is
      // actually in (read from the projection, not from local optimism), and a
      // click turns that mode off — a mode is entered by typing the command,
      // never by this chip. The Host is the only writer, so a click shows up
      // here when (and only when) it took effect.
      //
      // Config comes from the same `configForms` snapshot the settings card
      // reads, so the chip can never advertise a mode the config has disabled.
      function ModeButton(props) {
        const useProjection = typeof props?.useProjection === 'function'
          ? props.useProjection : noProjectionSeat;
        const projection = useProjection(MODE_PROJECTION_KEY);
        const shared = React.useSyncExternalStore(settingsSubscribe, settingsGetSnapshot, settingsGetSnapshot);
        // One state object, so the in-flight flag and the failure text are
        // published together and neither can be read half-applied.
        const [toggle, setToggle] = React.useState({ pending: false, error: null });

        const sessionId = props?.sessionId;
        const value = isObject(shared?.value) ? shared.value : undefined;
        const mode = sessionModeOf(projection);
        // No bound session or no config snapshot: nothing this chip may claim.
        const bound = sessionId !== undefined && sessionId !== null;
        // This chip is an EXIT control, exactly like the plan chip: it renders
        // only while a quick/hard mode is latched and clicking turns that mode
        // off. Normal mode shows nothing at all — a mode is entered by typing
        // `/quicktask` or `/hardtask`, never by this chip. The remaining
        // guards make a click meaningful: manager off or advisory (it would
        // not route), and a blank command name (no text could carry `off`).
        if (!bound || value === undefined) return null;
        if (value.enabled === false) return null;
        if (isObject(value.strategy) && value.strategy.mode === 'advisory') return null;
        if (mode === null) return null;
        const step = modeOffStep(mode, value);
        if (step === undefined) return null;

        const label = t(mode === 'quick' ? 'modeQuick' : 'modeHard');
        const busy = toggle.pending === true;
        const error = typeof toggle.error === 'string' ? toggle.error : null;
        // The title is the mode's own explanation while idle and the failure
        // line while a toggle failed, so a hovered or focused chip always says
        // what happened last.
        const modeTitle = t('modeButtonTitle', { mode: label });
        const title = error === null ? modeTitle : `${t('modeErrorPrefix')} ${error}`;

        const enact = async () => {
          if (busy) return;
          setToggle({ pending: true, error: null });
          try {
            const result = await ctx.remote.commands.execute(sessionId, step.text, []);
            setToggle({ pending: false, error: modeFailureOf(result, step.text) });
          } catch (reason) {
            // A refused or disconnected command service still leaves the chip
            // usable: the next click retries instead of wedging the button.
            setToggle({ pending: false, error: reason instanceof Error ? reason.message : String(reason) });
          }
        };

        return h('span', { style: S.modeWrap }, [
          h('button', {
            key: 'chip',
            type: 'button',
            style: {
              ...S.modeChip,
              ...(mode === null ? {} : S.modeChipActive),
              ...(busy ? S.modeChipBusy : {}),
            },
            // Rendered only while latched, so it is always pressed; the
            // pressed state is what tells a screen reader this chip toggles
            // the session's model mode off.
            'aria-pressed': true,
            'aria-busy': busy,
            'aria-label': modeTitle,
            disabled: busy,
            title,
            onClick: enact,
          }, label),
          error === null ? null : h('span', {
            key: 'error',
            role: 'status',
            'aria-live': 'polite',
            style: S.modeError,
          }, `${t('modeErrorPrefix')} ${error}`),
        ]);
      }

      safely('composer mode chip', () => use(() => ctx.slots.inject('conversation.input.left', () => {
        const disposer = ctx.slots.register({
          name: 'conversation.input.left',
          id: 'model-manager-mode',
          // The seat is an empty additive list beside the plan chip; `order`
          // only decides where this chip sits among any future siblings.
          order: 40,
          locale: LOCALE_NS,
        }, ModeButton);
        try {
          console.log('[model-manager] composer mode chip registered');
        } catch {
          /* logging is best-effort */
        }
        return disposer;
      }), 'model-manager: composer mode chip'));

      safely('settings page', () => use(() => ctx.slots.inject('settings.section', () => {
        const disposer = ctx.slots.register({
          name: 'settings.section',
          id: 'model-manager',
          order: 50,
          label: () => t('title'),
        }, Card);
        // A positive line at the moment the card actually lands. The apply-time
        // summary below cannot know whether this ran: `slots.inject` waits for the
        // owning declaration, so a count taken there would read 0 even on success.
        try {
          console.log('[model-manager] settings card registered');
        } catch {
          /* logging is best-effort */
        }
        return disposer;
      }), 'model-manager: settings page'));

      // Bind the shared per-namespace form when the Host serves it. This runs at
      // apply time, well before the user can navigate to the page, so the card's
      // first render already sees it.
      safely('settings form', () => ctx.inject(['configForms'], (scoped) => {
        configFormsService = scoped.configForms;
        settingsForm = safely('settings form get', () => scoped.configForms.get(ROW_NS));
        if (settingsForm !== undefined) {
          if (typeof settingsForm.subscribe === 'function') settingsSubscribe = settingsForm.subscribe.bind(settingsForm);
          if (typeof settingsForm.getSnapshot === 'function') settingsGetSnapshot = settingsForm.getSnapshot.bind(settingsForm);
        }
      }));

      // The initial update check runs after the form binds, so a custom
      // `update.registry` in the row config is honoured on the very first fetch.
      safely('initial update check', () => void checkUpdates());

      // One success line, so the browser console distinguishes "never applied"
      // from "applied but a step failed" (each failed step logs its own
      // `[model-manager] <step>: <error>` warning immediately above this).
      try {
        console.log('[model-manager] client half applied; locale registered, 4 registrations across 3 '
          + 'surfaces (settings section; session header utilities: usage + update chip; composer mode chip)');
      } catch {
        /* logging is best-effort */
      }
    }

    function formatTokens(value) {
      const n = Number.isSafeInteger(value) && value >= 0 ? value : 0;
      if (n >= 1000000) return `${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1)}M`;
      if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
      return String(n);
    }

    function roleKeyFor(role) {
      return role === 'main' ? 'roleMain'
        : role === 'planning' ? 'rolePlanning'
          : role === 'execution' ? 'roleExecution'
            : 'roleVision';
    }
    function hintKeyFor(role) {
      return role === 'main' ? 'roleMainHint'
        : role === 'planning' ? 'rolePlanningHint'
          : role === 'execution' ? 'roleExecutionHint'
            : 'roleVisionHint';
    }
    function modeKeyFor(mode) {
      return mode === 'managed' ? 'modeManaged' : mode === 'advisory' ? 'modeAdvisory' : 'modeHybrid';
    }

    return {
      // Each `remote.<namespace>` is its own cordis service, installed when the
      // package contributing it applies — `remote` itself existing does not mean
      // `remote.llm`, `remote.session` or `remote.commands` do. Declaring them
      // here parks this half until they are mounted. Without that, `apply` ran
      // first and both were `undefined`, which is exactly what emptied the model
      // pickers. `remote.commands` carries the composer mode chip's latch/off
      // calls; it arrives with the dsh-api-remotes assembly already injected by
      // the manifest, so this adds no new client package dependency.
      // `remote.models` (DSH 0.2.3+) is deliberately not listed here: older
      // hosts do not have it, so `apply` acquires it optionally with
      // `ctx.inject(['remote.models'], …)` and the legacy session catalog
      // bridges the gap until it mounts.
      inject: ['slots', 'locale', 'remote', 'remote.llm', 'remote.session', 'remote.commands'],
      apply,
    };
  },
});
