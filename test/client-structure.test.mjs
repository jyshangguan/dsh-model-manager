/**
 * Structural check of the client half, per the harness's verification guidance:
 * manifest/loadability and slot-registration shape only. No React/DOM emulation
 * and no claim about rendered appearance.
 */
import { PLUGIN, CLIENT, repoRoot, dshFile } from './paths.mjs';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = CLIENT;

let captured;
globalThis.window = { __ModuleLoader__: { load(def) { captured = def; } } };
await import('file://' + SRC + '?t=' + Date.now());

const required = [];
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props: { ...props }, children }),
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  useState: (initial) => [initial, () => {}],
  useMemo: (fn) => fn(),
};

const exported = captured.factory((name) => {
  required.push(name);
  if (name === 'react') return reactStub;
  throw new Error(`client half required a non-React module: ${name}`);
});

// ---- recording context -----------------------------------------------------
const localeCalls = [];
const slotInjects = [];
const registerCalls = [];
const effects = [];
const remoteOns = [];
const configFormGets = [];
const whileServedCalls = [];

const projectionFaces = [];
const usageFace = {
  getSnapshot: () => ({ routes: [{ provider: 'pku-corpus', model: 'qwen3.8-flash', requests: 3, uncachedInputTokens: 1200, outputTokens: 640, cacheReadTokens: 9000, cacheWriteTokens: 0, totalTokens: 11840 }] }),
  subscribe: () => () => {},
};
const services = {
  sessions: {
    binding: (sessionId) => ({
      sessionId,
      session: {
        projections: {
          faceOf(key) {
            projectionFaces.push(key);
            return usageFace;
          },
        },
      },
    }),
  },
  configForms: {
    get(entryId) {
      configFormGets.push(entryId);
      return {
        getSnapshot: () => ({ status: 'ready', value: { roles: {}, strategy: {} }, writable: true, revision: 1, mode: 'host' }),
        subscribe: () => () => {},
        mutate: async () => true,
      };
    },
    whileServed(namespaces, register) {
      whileServedCalls.push([...namespaces]);
      return register(new Set(namespaces));
    },
  },
};

const ctx = {
  effect(fn, label) { effects.push(label); const d = fn(); return () => { if (typeof d === 'function') d(); }; },
  inject(deps, cb) { const scoped = Object.create(ctx); for (const d of deps) scoped[d] = services[d]; return cb(scoped); },
  locale: {
    // The dictionaries themselves are captured too: the mode chip's copy has to
    // agree with the shipped locale/*.json files, and only the registered
    // dictionary can prove what the running page actually resolves.
    register: (ns, dicts) => {
      localeCalls.push({
        ns,
        en: Object.keys(dicts.en ?? {}),
        zh: Object.keys(dicts.zh ?? {}),
        enDict: dicts.en ?? {},
        zhDict: dicts.zh ?? {},
      });
      return () => {};
    },
    bind: (ns) => (key) => `${ns}.${key}`,
  },
  slots: {
    inject: (name, cb) => { slotInjects.push(name); return cb(); },
    register: (options, Component) => {
      // Mirror the real SlotCore.register contract (dsh-client-ui-slots/lib/index.js:163-189).
      if (options === undefined || options.name === undefined) throw new Error('slot "undefined" is not declared');
      const kind = options.name === 'plugins.row.config' ? 'keyed' : 'list';
      if (kind === 'list' && options.id === undefined) throw new Error('list slot requires options.id');
      if (kind === 'keyed' && options.key === undefined) throw new Error('keyed slot requires options.key');
      registerCalls.push({ options, Component });
      return () => {};
    },
  },
  remote: {
    $on: (event) => { remoteOns.push(event); return () => {}; },
    models: { catalog: async () => ({ ok: true, value: { groups: [], failures: [] } }) },
    session: { modelCatalog: async () => ({ ok: true, value: { groups: [], failures: [] } }) },
  },
};

console.log('1. factory id, and modules required at load');
console.log('   id      :', captured?.id, captured?.id === '@darkbear9494/dsh-model-manager' ? 'PASS' : 'FAIL');
console.log('   requires:', JSON.stringify(required), required.every((n) => n === 'react') ? 'PASS' : 'FAIL');

console.log('\n2. exports');
console.log('   inject:', JSON.stringify(exported.inject));
console.log('   apply :', typeof exported.apply === 'function' ? 'PASS' : 'FAIL');

exported.apply(ctx);
await new Promise((r) => setTimeout(r, 20));

console.log('\n3. locale:', JSON.stringify(localeCalls.map((c) => ({ ns: c.ns, en: c.en.length, zh: c.zh.length }))));
console.log('4. slots injected:', JSON.stringify(slotInjects));
for (const r of registerCalls) console.log('   register:', JSON.stringify(r.options), '| Component:', typeof r.Component);
console.log('5. configForms.get called with:', JSON.stringify(configFormGets));
console.log('   whileServed gated on     :', JSON.stringify(whileServedCalls));
console.log('6. remote subscriptions:', JSON.stringify(remoteOns));

// Static guard: every `ctx.remote.<ns>` the client half touches must be declared
// in `inject`. Each namespace is a separate cordis service mounted by its own
// package, so declaring only `remote` lets `apply` run before they exist — which
// is what once left every model picker empty.
const clientSource = readFileSync(SRC, 'utf8');
const usedNamespaces = new Set(
  [...clientSource.matchAll(/ctx\.remote\??\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]),
);
usedNamespaces.delete('$on');   // a method on the remote service, not a namespace
const declaredNamespaces = new Set(
  exported.inject.filter((n) => n.startsWith('remote.')).map((n) => n.slice('remote.'.length)),
);
// `remote.models` (DSH 0.2.3+) is acquired optionally inside `apply` instead of
// being a top-level inject, so hosts without it still mount the client half.
const optionalNamespaces = new Set(
  [...clientSource.matchAll(/ctx\.inject\(\[\s*'remote\.([A-Za-z_$][\w$]*)'/g)].map((m) => m[1]),
);
const undeclaredNamespaces = [...usedNamespaces]
  .filter((ns) => !declaredNamespaces.has(ns) && !optionalNamespaces.has(ns));
console.log(`   remote namespaces used: ${JSON.stringify([...usedNamespaces])}`);
console.log(`   declared in inject  : ${JSON.stringify([...declaredNamespaces])}`);
console.log(`   optional in inject  : ${JSON.stringify([...optionalNamespaces])}`);

const usageRegistration = registerCalls.find((r) => r.options?.name === 'conversation.session.header.utilities'
  && r.options?.id === 'model-manager-usage');
let usageProps;
let usageRendered;
if (usageRegistration !== undefined) {
  try {
    usageProps = usageRegistration.options.inject?.('session-under-test');
    usageRendered = usageRegistration.Component(usageProps);
  } catch (error) {
    console.log('   usage surface threw:', error?.message ?? error);
  }
}

// The update chip: renders nothing until the client-side update store says a
// newer version exists, so an offline or up-to-date deployment sees no chip.
const updateRegistration = registerCalls.find((r) => r.options?.id === 'model-manager-update');
let updateRendered = 'not-run';
if (updateRegistration !== undefined) {
  try {
    updateRendered = updateRegistration.Component(undefined);
  } catch (error) {
    updateRendered = `threw: ${error?.message ?? error}`;
  }
}

// Expanded state: the panel is what proves the value is attributed per model,
// since the collapsed trigger only shows one aggregate.
const previousUseState = reactStub.useState;
reactStub.useState = () => [true, () => {}];
let usageExpandedJson = '';
try {
  usageExpandedJson = JSON.stringify(usageRegistration ? usageRegistration.Component(usageProps) : null);
} finally {
  reactStub.useState = previousUseState;
}

const checks = [
  ['factory id is the package name', captured?.id === '@darkbear9494/dsh-model-manager'],
  ['only react is required', required.every((n) => n === 'react')],
  ['apply exported', typeof exported.apply === 'function'],
  ['every remote namespace used is declared or optionally injected',
    undeclaredNamespaces.length === 0, JSON.stringify(undeclaredNamespaces)],
  ['locale registered and en/zh key sets match',
    (localeCalls[0]?.en.length ?? 0) > 0
      && JSON.stringify([...localeCalls[0].en].sort()) === JSON.stringify([...localeCalls[0].zh].sort())
      && localeCalls[0].ns === 'dsh-model-manager'],
  ['Settings section slot injected', slotInjects.includes('settings.section')],
  ['all three surfaces are injected (settings page, header utilities ×2, composer left)',
    slotInjects.length === 4
    && slotInjects.includes('settings.section')
    && slotInjects.filter((name) => name === 'conversation.session.header.utilities').length === 2],
  ['settings page registered', registerCalls.some((r) => r.options?.id === 'model-manager' && r.options?.order === 50)],
  ['exactly four registrations', registerCalls.length === 4],
  ['update chip registered in the session header',
    registerCalls.some((r) => r.options?.name === 'conversation.session.header.utilities'
      && r.options?.id === 'model-manager-update'
      && r.options?.order === 70)],
  ['settings form bound to row ns', configFormGets.includes('model-manager')],
  ['settings page registered without a whileServed gate', whileServedCalls.length === 0],
  ['adapter invalidation subscribed', remoteOns.includes('llm/adapters-updated')],
  ['every registration carries name', registerCalls.every((r) => typeof r.options?.name === 'string')],
  ['usage surface registered in the session header',
    registerCalls.some((r) => r.options?.name === 'conversation.session.header.utilities'
      && r.options?.id === 'model-manager-usage')],
  ['the update chip renders nothing while the store is idle', updateRendered === null,
    String(updateRendered)],
  ['usage surface reads the host projection key', projectionFaces.includes('modelManagerUsage')],
  ['usage inject hands the component a projection face',
    usageProps !== undefined && typeof usageProps.face?.getSnapshot === 'function'],
  ['usage trigger renders collapsed with the wired total',
    JSON.stringify(usageRendered ?? '').includes('dsh-model-manager.usageTitle')
      && JSON.stringify(usageRendered ?? '').includes('12k')
      && !JSON.stringify(usageRendered ?? '').includes('pku-corpus')],
  ['expanding the trigger discloses the attributed route',
    usageExpandedJson.includes('pku-corpus/qwen3.8-flash')
      && usageExpandedJson.includes('dsh-model-manager.usageUncachedInput')
      && usageExpandedJson.includes('1,200') === false
      && usageExpandedJson.includes('1.2k')],
];

// ---- catalog sourcing ------------------------------------------------------
// Regression: DSH 0.2.3-alpha.3 moved the model catalog from
// `remote.session.modelCatalog()` to the session-independent
// `remote.models.catalog()`. Reading only the removed legacy spelling made the
// card fall back to the provider directory, whose dormant providers and full
// installed catalogs are not the user's model library. The modern namespace
// must be read without ever waiting on (or calling) the legacy one.
const llmCalls = [];
const catalogCalls = [];
let legacyCatalogCalls = 0;
let unhandled = null;
process.on('unhandledRejection', (reason) => { unhandled = reason; });

const hangCtx = {
  effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d(); }; },
  inject(deps, cb) { const scoped = Object.create(hangCtx); return cb(scoped); },
  locale: { register: () => () => {}, bind: () => (key) => key },
  slots: { inject: (name, cb) => cb(), register: () => () => {} },
  remote: {
    $on: () => () => {},
    models: {
      catalog: async () => {
        catalogCalls.push('models.catalog');
        return {
          ok: true,
          value: {
            groups: [{ id: 'pku-corpus', name: 'PKU Corpus Program', models: [{ id: 'qwen3.8-flash', name: 'qwen3.8-flash' }] }],
            failures: [],
          },
        };
      },
    },
    session: {
      modelCatalog: () => {
        legacyCatalogCalls += 1;
        return new Promise(() => {});
      },
    },
    llm: {
      listConfigurableProviders: async () => {
        llmCalls.push('listConfigurableProviders');
        return { ok: true, value: [{ provider: 'pku-corpus', displayName: 'PKU Corpus Program', settingsNs: 'llm-pi-ai' }] };
      },
      discoverModels: async (ns, request) => {
        llmCalls.push(`discoverModels:${ns}:${request?.provider}`);
        return { ok: true, value: [{ id: 'qwen3.8-flash', name: 'qwen3.8-flash', inputModalities: ['text'] }] };
      },
    },
  },
};
exported.apply(hangCtx);
await new Promise((r) => setTimeout(r, 80));

checks.push(
  ['the modern models catalog is called',
    catalogCalls.length > 0, JSON.stringify(catalogCalls)],
  ['the removed legacy session catalog is not called when models exists',
    legacyCatalogCalls === 0, String(legacyCatalogCalls)],
  ['the provider directory is still read for its metadata and modality hints',
    llmCalls.includes('listConfigurableProviders')
      && llmCalls.some((c) => c.startsWith('discoverModels:llm-pi-ai:pku-corpus'))],
  ['discoverModels is called with the provider settings namespace',
    llmCalls.includes('discoverModels:llm-pi-ai:pku-corpus')],
  ['the catalog load leaves no unhandled rejection', unhandled === null],
);
if (llmCalls.length > 0) console.log(`\n7. llm directory calls beside the modern model catalog: ${JSON.stringify(llmCalls)}`);

let passed = 0;
let failed = 0;
console.log('');
for (const [label, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  ok ? passed++ : failed++;
}

// ---- 8. settings card layout invariants ------------------------------------
// The model editor is a grid, and that is the whole fix: flex rows whose width
// depends on siblings cannot keep columns aligned once a row shows an extra
// control. These assertions pin the invariants that produce the alignment, so a
// later edit that reintroduces a wrapping flex row or drops a placeholder cell
// fails here instead of looking wrong on screen.
console.log('\n8. settings card layout');

const layoutRegistrations = [];
const layoutCtx = {
  effect: (fn) => { fn(); return () => {}; },
  inject: (deps, cb) => {
    const scoped = Object.create(layoutCtx);
    for (const dep of deps) scoped[dep] = dep === 'sessions' ? undefined : services[dep];
    cb(scoped);
  },
  locale: { register: () => () => {}, bind: (ns) => (key, params) => (params ? `${ns}.${key}:${params.count}` : `${ns}.${key}`) },
  slots: {
    inject: (name, cb) => (name === 'settings.section' ? cb() : () => {}),
    register: (options, Component) => { layoutRegistrations.push({ options, Component }); return () => {}; },
  },
  remote: {
    $on: () => () => {},
    // A catalog entry WITH reasoning efforts and one without, so both branches
    // of the effort column exist in the rendered tree.
    session: {
      modelCatalog: async () => ({
        ok: true,
        value: {
          groups: [{
            id: 'pku-corpus',
            name: 'PKU',
            models: [
              { id: 'qwen3.8-max-0902', name: 'Qwen Max', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
              { id: 'qwen3.8-flash', name: 'Qwen Flash' },
            ],
          }],
          failures: [],
        },
      }),
    },
  },
};
exported.apply(layoutCtx);

const card = layoutRegistrations.find((r) => r.options?.id === 'model-manager')?.Component;
const cardState = {
  status: 'ready',
  revision: 3,
  writable: true,
  value: {
    enabled: true,
    strategy: { mode: 'hybrid' },
    roles: {
      main: { models: [{ provider: 'pku-corpus', model: 'qwen3.8-max-0902' }, { provider: 'pku-corpus', model: 'qwen3.8-flash' }] },
      planning: { models: [] },
      execution: { models: [] },
      vision: { models: [] },
    },
  },
};

const layoutChecks = [];
let cardTree;
try {
  // The card's sections are collapsed by default; a structure test asserts
  // on their CONTENT, so this render forces them open — the same stub
  // override the usage panel already uses, scoped to the section state.
  const previousUseState = reactStub.useState;
  reactStub.useState = (initial) => {
    if (typeof initial === 'object' && initial !== null && 'config' in initial) {
      return [{ config: true, usage: true, check: true }, () => {}];
    }
    return [initial, () => {}];
  };
  try {
    cardTree = card({ form: { state: cardState, mutate: async () => true } });
  } finally {
    reactStub.useState = previousUseState;
  }
} catch (error) {
  layoutChecks.push(['card renders a populated role without throwing', false, String(error?.message ?? error)]);
}
if (cardTree !== undefined) layoutChecks.push(['card renders a populated role without throwing', true]);

const nodes = [];
(function walk(node) {
  if (node === null || node === undefined || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach(walk); return; }
  if (node.type !== undefined) nodes.push(node);
  walk(node.children);
  if (node.props?.style === undefined) return;
})(cardTree);

const grids = nodes.filter((n) => n.props?.style?.display === 'grid');
layoutChecks.push(['one grid container per role, so every role aligns on its own',
  grids.length === 4, `found ${grids.length}`]);
layoutChecks.push(['the grid declares index, model, effort and action tracks',
  grids.every((g) => g.props?.style?.gridTemplateColumns === 'auto minmax(0, 1fr) auto auto'),
  grids[0]?.props?.style?.gridTemplateColumns]);
layoutChecks.push(['no grid cell reflows, which is what misaligned the old flex rows',
  grids.every((g) => g.props?.style?.flexWrap === undefined),
  JSON.stringify(grids.map((g) => g.props?.style?.flexWrap))]);

// Two models must emit two complete 4-cell groups.
const gridChildren = grids[0]?.children ?? [];
const flat = [];
// Descend into each node's own children too: the action buttons live inside the
// action cell, so a flatten that only walks arrays stops one level above them.
(function flatten(list) {
  for (const item of list ?? []) {
    if (Array.isArray(item)) { flatten(item); continue; }
    if (item === null || typeof item !== 'object') continue;
    flat.push(item);
    flatten(item.children);
  }
})(gridChildren);
const cellNodes = (grids[0]?.children ?? []).flat(9).filter((c) => c !== null && typeof c === 'object');
// Four cells per row (index, model, effort-or-placeholder, actions), plus the
// add affordance. The per-role pick line is gone since 0.2.0: selection is one
// top-level control, so a two-model role emits no extra grid child.
layoutChecks.push(['every row emits all four cells, effort placeholder included',
  cellNodes.length === 2 * 4 + 1, `cells ${cellNodes.length}`]);
const modelSelects = flat.filter((n) => n.type === 'select' && String(n.props?.['aria-label'] ?? '').match(/Main \d$/));
layoutChecks.push(['each model gets its own value select', modelSelects.length === 2, `found ${modelSelects.length}`]);
const actionSpans = flat.filter((n) => n.props?.style?.display === 'inline-flex'
  && (n.children ?? []).some((c) => c?.type === 'button'));
layoutChecks.push(['each row carries an action cell', actionSpans.length >= 2, `found ${actionSpans.length}`]);
const upButtons = flat.filter((n) => n.type === 'button' && String(n.props?.['aria-label'] ?? '').startsWith('dsh-model-manager.moveUp'));
layoutChecks.push(['move-up exists on every row, disabled on the first',
  upButtons.length === 2 && upButtons[0]?.props?.disabled === true,
  upButtons.map((b) => b.props?.disabled).join(',')]);
layoutChecks.push(['glyph-only buttons still name themselves',
  upButtons.every((b) => typeof b.props?.['aria-label'] === 'string' && typeof b.props?.title === 'string')]);

const addSelect = flat.find((n) => n.type === 'select' && String(n.props?.['aria-label'] ?? '').includes('addModel'));
layoutChecks.push(['the add control is styled as an affordance, not a model row',
  addSelect?.props?.style?.borderStyle === 'dashed' && addSelect?.props?.style?.background === 'transparent',
  JSON.stringify(addSelect?.props?.style ?? {})]);
layoutChecks.push(['the add control spans the value columns',
  addSelect?.props?.style?.gridColumn === '2 / -1', addSelect?.props?.style?.gridColumn]);

// 0.2.0: selection is ONE top-level control next to the mode control, and no
// per-role pick control remains anywhere in the card.
const pickSelects = nodes.filter((n) => n.type === 'select' && String(n.props?.['aria-label'] ?? '') === 'dsh-model-manager.pick');
layoutChecks.push(['one shared selection control exists',
  pickSelects.length === 1 && pickSelects[0]?.props?.value === 'first',
  `found ${pickSelects.length}, value ${pickSelects[0]?.props?.value}`]);
const perRolePick = nodes.filter((n) => n.type === 'select' && String(n.props?.['aria-label'] ?? '').endsWith('— dsh-model-manager.pick'));
layoutChecks.push(['no per-role selection control remains', perRolePick.length === 0, `found ${perRolePick.length}`]);
const pickHint = nodes.find((n) => n.type === 'span' && Array.isArray(n.children) && n.children.includes('dsh-model-manager.pickHint'));
layoutChecks.push(['the shared selection control carries a hint', pickHint !== undefined, 'pickHint span']);

for (const [label, ok, detail] of layoutChecks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok && detail !== undefined) console.log(`        ${detail}`);
  ok ? passed++ : failed++;
}

// ---- 8b. a role never offers the same model twice --------------------------
// The add affordance already excluded used models, but each row's model select
// offered the whole catalog, so editing a row to a model another row already
// used created a duplicate the host then silently dropped. These checks pin the
// picker exclusion, the fail-closed onChange guards, and that a row's own current
// value stays selectable even for a duplicate or a not-in-catalog route.
console.log('\n8b. duplicate-model guard in the role editor');
const dupChecks = [];
const dupRegistrations = [];
const dupCtx = {
  effect: (fn) => { fn(); return () => {}; },
  inject: (deps, cb) => {
    const scoped = Object.create(dupCtx);
    for (const dep of deps) scoped[dep] = dep === 'sessions' ? undefined : services[dep];
    cb(scoped);
  },
  locale: { register: () => () => {}, bind: (ns) => (key) => `${ns}.${key}` },
  slots: {
    inject: (name, cb) => (name === 'settings.section' ? cb() : () => {}),
    register: (options, Component) => { dupRegistrations.push({ options, Component }); return () => {}; },
  },
  remote: {
    $on: () => () => {},
    session: {
      modelCatalog: async () => ({
        ok: true,
        value: {
          groups: [{
            id: 'pku-corpus', name: 'PKU',
            models: [
              { id: 'qwen3.8-max-0902', name: 'Qwen Max', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
              { id: 'qwen3.8-flash', name: 'Qwen Flash' },
              { id: 'qwen3.8-omni', name: 'Qwen Omni' },
            ],
          }],
          failures: [],
        },
      }),
    },
  },
};
exported.apply(dupCtx);
// The catalog loads asynchronously; let it resolve so the effort controls and
// the catalog-fed options exist in the rendered tree (same wait section 10 uses).
await new Promise((r) => setTimeout(r, 30));
const dupCard = dupRegistrations.find((r) => r.options?.id === 'model-manager')?.Component;
const K = (provider, model) => `${provider}\u0000${model}`;
const PKC = 'pku-corpus';
const MAX = K(PKC, 'qwen3.8-max-0902');
const FLASH = K(PKC, 'qwen3.8-flash');
const OMNI = K(PKC, 'qwen3.8-omni');

const renderDup = (roles) => {
  const writes = [];
  const state = { status: 'ready', revision: 1, writable: true, value: { enabled: true, strategy: { mode: 'hybrid' }, roles } };
  const previous = reactStub.useState;
  reactStub.useState = (initial) => (typeof initial === 'object' && initial !== null && 'config' in initial)
    ? [{ config: true, usage: true, check: true }, () => {}]
    : [initial, () => {}];
  let tree;
  try {
    tree = dupCard({ form: { state, mutate: async (ops) => { writes.push(ops); return true; } } });
  } finally {
    reactStub.useState = previous;
  }
  return { tree, writes };
};
const nodesOf = (tree) => {
  const out = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.type !== undefined) out.push(node);
    walk(node.children);
  })(tree);
  return out;
};
const optionValues = (select) => {
  const out = [];
  (function walk(list) {
    for (const item of list ?? []) {
      if (Array.isArray(item)) { walk(item); continue; }
      if (item === null || typeof item !== 'object') continue;
      if (item.type === 'option') out.push(item.props?.value);
      walk(item.children);
    }
  })(select?.children);
  return out;
};
const mainSelects = (tree) => nodesOf(tree)
  .filter((n) => n.type === 'select' && /roleMain \d$/.test(String(n.props?.['aria-label'] ?? '')));
const addSelectOf = (tree) => nodesOf(tree)
  .find((n) => n.type === 'select' && String(n.props?.['aria-label'] ?? '').includes('addModel'));
const effortSelects = (tree) => nodesOf(tree)
  .filter((n) => n.type === 'select' && /roleMain \d — /.test(String(n.props?.['aria-label'] ?? '')));

{
  const { tree, writes } = renderDup({
    main: { models: [{ provider: PKC, model: 'qwen3.8-max-0902' }, { provider: PKC, model: 'qwen3.8-flash' }] },
    planning: { models: [] }, execution: { models: [] }, vision: { models: [] },
  });
  const selects = mainSelects(tree);
  dupChecks.push(['two model rows render', selects.length === 2, `found ${selects.length}`]);
  const first = optionValues(selects[0]);
  const second = optionValues(selects[1]);
  dupChecks.push(['row 1 keeps its own model but not the model row 2 uses',
    first.includes(MAX) && !first.includes(FLASH), JSON.stringify(first)]);
  dupChecks.push(['row 2 keeps its own model but not the model row 1 uses',
    second.includes(FLASH) && !second.includes(MAX), JSON.stringify(second)]);
  dupChecks.push(['a free catalog model stays offered on every row',
    first.includes(OMNI) && second.includes(OMNI), JSON.stringify([first, second])]);
  const add = optionValues(addSelectOf(tree));
  dupChecks.push(['the add affordance offers neither used model',
    !add.includes(MAX) && !add.includes(FLASH) && add.includes(OMNI), JSON.stringify(add)]);

  // Fail-closed guards: a duplicate pick writes nothing.
  const before = writes.length;
  const refused = selects[0].props.onChange({ target: { value: FLASH } });
  dupChecks.push(['editing a row to another row\'s model is refused',
    refused === undefined && writes.length === before, `writes ${writes.length}`]);
  const refusedAdd = addSelectOf(tree).props.onChange({ target: { value: MAX } });
  dupChecks.push(['adding a model the role already uses is refused',
    refusedAdd === undefined && writes.length === before, `writes ${writes.length}`]);

  // A non-duplicate pick still writes the whole list atomically.
  await selects[0].props.onChange({ target: { value: OMNI } });
  dupChecks.push(['a free model pick still saves',
    writes.length === before + 1
      && JSON.stringify(writes[writes.length - 1]) === JSON.stringify([{ op: 'set', path: ['roles', 'main', 'models'],
        value: [{ provider: PKC, model: 'qwen3.8-omni' }, { provider: PKC, model: 'qwen3.8-flash' }] }]),
    JSON.stringify(writes[writes.length - 1])]);
}

{
  // A duplicate already present in stored config (older card or YAML) must not
  // make either row silently show a different value: each keeps its own key.
  const { tree } = renderDup({
    main: { models: [{ provider: PKC, model: 'qwen3.8-max-0902' }, { provider: PKC, model: 'qwen3.8-max-0902' }] },
    planning: { models: [] }, execution: { models: [] }, vision: { models: [] },
  });
  const selects = mainSelects(tree);
  dupChecks.push(['a pre-existing duplicate keeps both rows showing their own model',
    selects.length === 2 && optionValues(selects[0]).includes(MAX) && optionValues(selects[1]).includes(MAX),
    JSON.stringify(selects.map(optionValues))]);
}

{
  // A route the catalog no longer advertises stays selectable.
  const { tree } = renderDup({
    main: { models: [{ provider: PKC, model: 'ghost-model' }] },
    planning: { models: [] }, execution: { models: [] }, vision: { models: [] },
  });
  const selects = mainSelects(tree);
  dupChecks.push(['a not-in-catalog route keeps its own value selectable',
    selects.length === 1 && optionValues(selects[0]).includes(K(PKC, 'ghost-model')),
    JSON.stringify(selects.map(optionValues))]);
}

{
  // Effort variants of one model are distinct failover candidates, but collapsing
  // one onto another row's exact provider/model/effort must not persist a duplicate.
  const { tree, writes } = renderDup({
    main: { models: [{ provider: PKC, model: 'qwen3.8-max-0902' }, { provider: PKC, model: 'qwen3.8-max-0902', reasoningEffort: 'high' }] },
    planning: { models: [] }, execution: { models: [] }, vision: { models: [] },
  });
  const efforts = effortSelects(tree);
  dupChecks.push(['effort variants render an effort control per row', efforts.length === 2, `found ${efforts.length}`]);
  const before = writes.length;
  const collapseRow1 = efforts[0].props.onChange({ target: { value: 'high' } });
  const collapseRow2 = efforts[1].props.onChange({ target: { value: '' } });
  dupChecks.push(['collapsing either effort onto the other row\'s exact selection is refused',
    collapseRow1 === undefined && collapseRow2 === undefined && writes.length === before, `writes ${writes.length}`]);
  await efforts[1].props.onChange({ target: { value: 'high' } });
  dupChecks.push(['keeping a distinct effort still saves', writes.length === before + 1, `writes ${writes.length}`]);
}

for (const [label, ok, detail] of dupChecks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok && detail !== undefined) console.log(`        ${detail}`);
  ok ? passed++ : failed++;
}

// ---- 9. theme tokens are real ----------------------------------------------
// `Theme.listTokens` (Client inspect provider) is the authoritative set; the
// list below was read from it against the running page. Inventing a token does
// not throw: `var()` with an unknown custom property drops the declaration, so
// the element silently inherits a color and the intent is lost without a trace.
const LEGAL_TOKENS = new Set([
  '--dsw-alias-bg-base', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-bg-overlay',
  '--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary', '--dsw-alias-label-secondary',
  '--dsw-alias-state-error-primary', '--dsw-alias-state-idle-primary',
  '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary',
  '--dsw-specific-sidebar-fill',
]);
const tokens = [...clientSource.matchAll(/--dsw-[a-z0-9-]+/gi)].map((m) => m[0]);
const invented = tokens.filter((t) => !LEGAL_TOKENS.has(t) && t !== '--dsw-alias-');
console.log('\n9. theme tokens');
console.log(`${invented.length === 0 ? 'PASS' : 'FAIL'}  every theme token used is published by Theme.listTokens`);
if (invented.length > 0) console.log(`        invented: ${[...new Set(invented)].join(', ')}`);
invented.length === 0 ? passed++ : failed++;

// ---- 10. model check section ----------------------------------------------
// The check panel needs neither this plugin's config nor its form, so it lives
// inside the same card but outside the form-dependent branch. These assertions
// pin that placement: present in a normal render, and still present in the
// no-form render that must keep showing the warning.
console.log('\n10. model check section');
const sectionChecks = [];

const checkSectionNode = nodes.find((n) => String(n.props?.['aria-label'] ?? '') === 'dsh-model-manager.checkTitle');
sectionChecks.push(['the settings card carries a model check section',
  checkSectionNode !== undefined, 'aria-label dsh-model-manager.checkTitle']);

// A page that supplied no form: the card must warn AND still render the check
// section beneath it. `shared` would normally provide the snapshot, so this ctx
// makes `configForms.get` miss for this plugin's own namespace.
const noFormRegistrations = [];
const noFormCtx = {
  effect: (fn) => { fn(); return () => {}; },
  inject: (deps, cb) => {
    const scoped = Object.create(noFormCtx);
    for (const dep of deps) {
      scoped[dep] = dep === 'configForms' ? { get: () => undefined, whileServed: () => undefined } : services[dep];
    }
    return cb(scoped);
  },
  locale: { register: () => () => {}, bind: (ns) => (key) => `${ns}.${key}` },
  slots: {
    inject: (name, cb) => (name === 'settings.section' ? cb() : () => {}),
    register: (options, Component) => { noFormRegistrations.push({ options, Component }); return () => {}; },
  },
  remote: {
    $on: () => () => {},
    session: { modelCatalog: async () => ({ ok: true, value: { groups: [], failures: [] } }) },
    models: {
      catalog: async () => ({
        ok: true,
        value: {
          groups: [{
            id: 'pku-corpus',
            name: 'PKU',
            models: [{ id: 'qwen3.8-flash', name: 'qwen3.8-flash' }],
          }],
          failures: [],
        },
      }),
    },
    llm: {
      listConfigurableProviders: async () => ({
        ok: true,
        value: [{ provider: 'pku-corpus', displayName: 'PKU', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'pku-corpus'] }],
      }),
      discoverModels: async () => ({ ok: true, value: [{ id: 'qwen3.8-flash', inputModalities: ['text'] }] }),
    },
  },
};
exported.apply(noFormCtx);
await new Promise((r) => setTimeout(r, 30));

const noFormCard = noFormRegistrations.find((r) => r.options?.id === 'model-manager')?.Component;
let noFormJson = '';
try {
  // The check section must be open for its controls to appear in the JSON.
  const previousUseState = reactStub.useState;
  reactStub.useState = (initial) => {
    if (typeof initial === 'object' && initial !== null && 'config' in initial) {
      return [{ config: false, usage: false, check: true }, () => {}];
    }
    return [initial, () => {}];
  };
  try {
    noFormJson = JSON.stringify(noFormCard === undefined ? null : noFormCard(undefined));
  } finally {
    reactStub.useState = previousUseState;
  }
} catch (error) {
  noFormJson = `threw: ${error?.message ?? error}`;
}
sectionChecks.push(['the no-form render keeps the warning',
  noFormJson.includes('dsh-model-manager.noForm')]);
sectionChecks.push(['the no-form render still shows the check section',
  noFormJson.includes('dsh-model-manager.checkTitle')]);
sectionChecks.push(['the check section offers the one-click probe control',
  noFormJson.includes('dsh-model-manager.probeRun')
    && !noFormJson.includes('dsh-model-manager.checkRun')]);
sectionChecks.push(['the check select is fed by the catalog with modalities in the label',
  noFormJson.includes('qwen3.8-flash · text')]);

for (const [label, ok, detail] of sectionChecks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok && detail !== undefined) console.log(`        ${detail}`);
  ok ? passed++ : failed++;
}

// ---- 11. composer mode chip -----------------------------------------------
// `/quicktask` and `/hardtask` latch a sticky per-session mode. The chip is a
// READER of the Host's `modelManagerMode` projection plus one
// `remote.commands.execute` call, so these assertions drive the registered
// component itself: the exact gesture per click, the guards that hide it, the
// in-flight/failure surfaces, and the copy it renders.
console.log('\n11. composer mode chip');

const modeRegistrations = [];
const modeSlotInjects = [];
const modeCommandCalls = [];
let modeConfig;
let modeNextResult = { ok: true, value: { commandId: 'cmd-0', result: { kind: 'success' } } };

const modeForm = {
  getSnapshot: () => ({
    status: 'ready', value: modeConfig, writable: true, revision: 7, mode: 'host',
  }),
  subscribe: () => () => {},
  mutate: async () => true,
};

const modeCtx = {
  effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d(); }; },
  inject(deps, cb) {
    const scoped = Object.create(modeCtx);
    for (const dep of deps) {
      scoped[dep] = dep === 'configForms' ? { get: () => modeForm, whileServed: () => undefined } : services[dep];
    }
    return cb(scoped);
  },
  locale: {
    register: () => () => {},
    // Mirrors the Host's `{placeholder}` interpolation, so a title assertion
    // sees the mode name rather than only the key.
    bind: (ns) => (key, params) => (params === undefined
      ? `${ns}.${key}`
      : `${ns}.${key}(${Object.entries(params).map(([name, value]) => `${name}=${value}`).join(',')})`),
  },
  slots: {
    inject: (name, cb) => { modeSlotInjects.push(name); return cb(); },
    register: (options, Component) => { modeRegistrations.push({ options, Component }); return () => {}; },
  },
  remote: {
    $on: () => () => {},
    session: { modelCatalog: async () => ({ ok: true, value: { groups: [], failures: [] } }) },
    commands: {
      execute: async (sessionId, text, args) => {
        modeCommandCalls.push({ sessionId, text, args });
        return modeNextResult;
      },
    },
  },
};
exported.apply(modeCtx);
await new Promise((r) => setTimeout(r, 20));

const modeRegistration = modeRegistrations.find((r) => r.options?.name === 'conversation.input.left');
const ModeButton = modeRegistration?.Component ?? (() => null);

// Two roles with one model each: the configuration in which either mode can be
// latched, so the chip renders for both labels.
const MODE_CONFIG = {
  enabled: true,
  strategy: { mode: 'hybrid', quickTaskCommand: 'quicktask', hardTaskCommand: 'hardtask' },
  roles: {
    execution: { models: [{ provider: 'pku-corpus', model: 'qwen3.8-flash' }] },
    planning: { models: [{ provider: 'pku-corpus', model: 'kimi-k3.1-pro' }] },
  },
};

// The component keeps the in-flight flag and the failure text in ONE state
// object, so a stateful `useState` stub is enough to emulate a click followed by
// React's re-render — the only way to observe a real execute result.
const modeToggleState = { pending: false, error: null };
const modeReset = () => { modeToggleState.pending = false; modeToggleState.error = null; };

function modeRender(options = {}) {
  const sessionId = 'sessionId' in options ? options.sessionId : 'session-mode';
  const configValue = 'configValue' in options ? options.configValue : modeConfig;
  if ('configValue' in options) modeConfig = configValue;
  if ('pending' in options) modeToggleState.pending = options.pending;
  if ('error' in options) modeToggleState.error = options.error;
  const projection = 'mode' in options ? options.mode : undefined;
  const previousUseState = reactStub.useState;
  reactStub.useState = () => [
    { pending: modeToggleState.pending, error: modeToggleState.error },
    (next) => {
      const value = typeof next === 'function'
        ? next({ pending: modeToggleState.pending, error: modeToggleState.error })
        : next;
      modeToggleState.pending = value?.pending === true;
      modeToggleState.error = typeof value?.error === 'string' ? value.error : null;
    },
  ];
  try {
    return ModeButton({
      sessionId,
      useProjection: (key) => (key === 'modelManagerMode' ? projection : undefined),
    });
  } finally {
    reactStub.useState = previousUseState;
  }
}

function modeNodes(tree) {
  const nodes = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.type !== undefined) nodes.push(node);
    walk(node.children);
  })(tree);
  return nodes;
}
const modeButtonOf = (tree) => modeNodes(tree).find((node) => node.type === 'button');
const modeClick = async (button) => {
  if (typeof button?.props?.onClick === 'function') await button.props.onClick();
};

const modeChecks = [];

// -- registration ------------------------------------------------------------
modeChecks.push(['the chip is injected and registered into conversation.input.left',
  modeSlotInjects.includes('conversation.input.left')
    && modeRegistration?.options?.name === 'conversation.input.left']);
modeChecks.push(['the registration id/order/component are the ones the slot renders',
  modeRegistration?.options?.id === 'model-manager-mode'
    && modeRegistration?.options?.order === 40
    && typeof ModeButton === 'function']);
modeChecks.push(['the registration binds this plugin locale namespace',
  modeRegistration?.options?.locale === 'dsh-model-manager']);

// -- the exit chip: visible only while a mode is latched ---------------------
// Like the plan chip beside it, this control exists only while the session is
// IN the mode: a normal session shows nothing at all, and a click turns the
// latched mode off. The mode is entered by typing the command, never by this
// chip, so there is no cycle to walk here.
modeReset();
modeConfig = MODE_CONFIG;
modeCommandCalls.length = 0;

const normalTree = modeRender({ mode: undefined });
const normalNullTree = modeRender({ mode: { mode: null } });
modeChecks.push(['renders nothing in normal mode (no projection value, or an explicit null)',
  normalTree === null && normalNullTree === null,
  JSON.stringify(normalTree)]);

const quickTree = modeRender({ mode: { mode: 'quick' } });
const quickButton = modeButtonOf(quickTree);
const quickTitle = String(quickButton?.props?.title ?? '');
modeChecks.push(['a latched quick mode renders the quick label',
  quickButton?.children?.[0] === 'dsh-model-manager.modeQuick',
  String(quickButton?.children?.[0])]);
const hardButton = modeButtonOf(modeRender({ mode: { mode: 'hard' } }));
modeChecks.push(['a latched hard mode renders the hard label',
  hardButton?.children?.[0] === 'dsh-model-manager.modeHard',
  String(hardButton?.children?.[0])]);
modeChecks.push(['the chip reads as pressed in both latched modes',
  quickButton?.props?.['aria-pressed'] === true && hardButton?.props?.['aria-pressed'] === true]);
modeChecks.push(['the idle title localizes the active mode behind the title key',
  quickTitle.includes('dsh-model-manager.modeButtonTitle')
    && quickTitle.includes('mode=dsh-model-manager.modeQuick'),
  quickTitle]);

modeCommandCalls.length = 0;
await modeClick(modeButtonOf(modeRender({ mode: { mode: 'quick' } })));
modeChecks.push(['one click turns the active mode off with its off command',
  JSON.stringify(modeCommandCalls.map((call) => call.text)) === JSON.stringify(['/quicktask off']),
  JSON.stringify(modeCommandCalls.map((call) => call.text))]);
modeChecks.push(['every execute call names the session and passes an empty argv',
  modeCommandCalls.length === 1
    && modeCommandCalls.every((call) => call.sessionId === 'session-mode'
      && Array.isArray(call.args) && call.args.length === 0)]);

// -- off uses the ACTIVE mode's command name ---------------------------------
modeReset();
modeConfig = {
  ...MODE_CONFIG,
  strategy: { ...MODE_CONFIG.strategy, quickTaskCommand: 'fastwork', hardTaskCommand: 'deepwork' },
};
modeCommandCalls.length = 0;
await modeClick(modeButtonOf(modeRender({ mode: { mode: 'hard' } })));
modeChecks.push(['off from Hard uses Hard\'s configured command name',
  modeCommandCalls[0]?.text === '/deepwork off'
    && modeCommandCalls[0]?.text !== '/hardtask off'
    && modeCommandCalls[0]?.text !== '/fastwork off',
  JSON.stringify(modeCommandCalls.map((call) => call.text))]);

modeReset();
modeConfig = {
  ...MODE_CONFIG,
  strategy: { ...MODE_CONFIG.strategy, quickTaskCommand: 'fastwork', hardTaskCommand: 'deepwork' },
  roles: { execution: MODE_CONFIG.roles.execution, planning: { models: [] } },
};
modeCommandCalls.length = 0;
await modeClick(modeButtonOf(modeRender({ mode: { mode: 'quick' } })));
modeChecks.push(['off from Quick uses Quick\'s configured command name',
  modeCommandCalls[0]?.text === '/fastwork off',
  JSON.stringify(modeCommandCalls.map((call) => call.text))]);

// -- render guards -----------------------------------------------------------
modeReset();
modeConfig = MODE_CONFIG;
const guardNull = (options) => modeRender(options) === null;
modeChecks.push(['renders nothing without a bound session',
  guardNull({ sessionId: undefined, mode: { mode: 'quick' }, configValue: MODE_CONFIG })
    && guardNull({ sessionId: null, mode: { mode: 'quick' }, configValue: MODE_CONFIG })]);
modeChecks.push(['renders nothing while the manager is disabled',
  guardNull({ mode: { mode: 'quick' }, configValue: { ...MODE_CONFIG, enabled: false } })]);
modeChecks.push(['renders nothing in advisory mode, which never rewrites a route',
  guardNull({
    mode: { mode: 'quick' },
    configValue: { ...MODE_CONFIG, strategy: { ...MODE_CONFIG.strategy, mode: 'advisory' } },
  })]);
modeChecks.push(['renders nothing when the ACTIVE mode\'s command name is blank',
  guardNull({
    mode: { mode: 'quick' },
    configValue: {
      ...MODE_CONFIG,
      strategy: { ...MODE_CONFIG.strategy, quickTaskCommand: '' },
    },
  })

  // The other name being blank is irrelevant: only the active mode's own name
  // supplies the off text.
  && modeRender({
    mode: { mode: 'quick' },
    configValue: {
      ...MODE_CONFIG,
      strategy: { ...MODE_CONFIG.strategy, hardTaskCommand: '' },
    },
  }) !== null]);
modeChecks.push(['stays visible with an emptied role — off is unconditional on the Host',
  modeRender({
    mode: { mode: 'hard' },
    configValue: {
      ...MODE_CONFIG,
      roles: { execution: MODE_CONFIG.roles.execution, planning: { models: [] } },
    },
  }) !== null]);

// -- in-flight and failure ---------------------------------------------------
modeReset();
modeConfig = MODE_CONFIG;
modeCommandCalls.length = 0;
const pendingTree = modeRender({ mode: { mode: 'quick' }, pending: true });
const pendingButton = modeButtonOf(pendingTree);
await modeClick(pendingButton);
modeChecks.push(['an in-flight toggle disables the button and marks it busy',
  pendingButton?.props?.disabled === true
    && pendingButton?.props?.['aria-busy'] === true
    && pendingButton?.props?.['aria-pressed'] === true]);
modeChecks.push(['a disabled in-flight button cannot issue a second command',
  modeCommandCalls.length === 0, JSON.stringify(modeCommandCalls.map((call) => call.text))]);

modeReset();
const errorTree = modeRender({ mode: { mode: 'quick' }, error: 'host said no' });
const errorButton = modeButtonOf(errorTree);
const errorLive = modeNodes(errorTree).find((node) => node.props?.['aria-live'] === 'polite');
modeChecks.push(['a failure keeps the button enabled and surfaces the message in its title',
  errorButton?.props?.disabled === false
    && String(errorButton?.props?.title ?? '').includes('dsh-model-manager.modeErrorPrefix')
    && String(errorButton?.props?.title ?? '').includes('host said no'),
  String(errorButton?.props?.title ?? '')]);
modeChecks.push(['a failure also renders a visually hidden aria-live status line',
  errorLive !== undefined
    && errorLive.props?.role === 'status'
    && JSON.stringify(errorLive.children ?? '').includes('host said no')
    && JSON.stringify(errorLive.children ?? '').includes('dsh-model-manager.modeErrorPrefix')]);

// The wiring itself: an ok:false result from execute must reach that state.
modeReset();
modeConfig = MODE_CONFIG;
modeCommandCalls.length = 0;
modeNextResult = { ok: false, error: { message: 'host refused the switch', code: 'REFUSED' } };
await modeClick(modeButtonOf(modeRender({ mode: { mode: 'quick' } })));
const failedAgain = modeButtonOf(modeRender({ mode: { mode: 'quick' } }));
modeChecks.push(['an ok:false execute result is surfaced, not swallowed',
  modeCommandCalls[0]?.text === '/quicktask off'
    && failedAgain?.props?.disabled === false
    && String(failedAgain?.props?.title ?? '').includes('host refused the switch'),
  String(failedAgain?.props?.title ?? '')]);

// -- a command that ran and refused is also a failure ------------------------
// `execute` reports "the command exists but its handler returned an error" in
// the VALUE, not in `ok`; a mode gesture hits that path when the config changed
// between this render and the click. Swallowing it would leave a chip whose
// label never moves and never says why.
modeReset();
modeCommandCalls.length = 0;
modeNextResult = {
  ok: true,
  value: { commandId: 'cmd-1', result: { kind: 'error', text: '/quicktask: no execution model is configured' } },
};
await modeClick(modeButtonOf(modeRender({ mode: { mode: 'quick' } })));
const refusedAgain = modeButtonOf(modeRender({ mode: { mode: 'quick' } }));
modeChecks.push(['a command that ran and refused surfaces its own error text',
  String(refusedAgain?.props?.title ?? '').includes('no execution model is configured')
    && refusedAgain?.props?.disabled === false,
  String(refusedAgain?.props?.title ?? '')]);

// -- a successful toggle leaves no error line -------------------------------
modeReset();
modeCommandCalls.length = 0;
modeNextResult = { ok: true, value: { commandId: 'cmd-2', result: { kind: 'success' } } };
await modeClick(modeButtonOf(modeRender({ mode: { mode: 'quick' } })));
const succeededTree = modeRender({ mode: { mode: 'quick' } });
modeChecks.push(['a successful toggle shows no failure surface',
  modeNodes(succeededTree).every((node) => node.props?.['aria-live'] !== 'polite')
    && !String(modeButtonOf(succeededTree)?.props?.title ?? '').includes('modeErrorPrefix')]);
modeNextResult = { ok: true, value: { commandId: 'cmd-3', result: { kind: 'success' } } };

// -- locale copy: registered dictionary AND both shipped files ---------------
const MODE_KEYS = ['modeNormal', 'modeQuick', 'modeHard', 'modeButtonTitle', 'modeErrorPrefix'];
const enJson = JSON.parse(readFileSync(join(repoRoot, 'locale', 'en.json'), 'utf8'));
const zhJson = JSON.parse(readFileSync(join(repoRoot, 'locale', 'zh.json'), 'utf8'));
const registeredEn = localeCalls[0]?.enDict ?? {};
const registeredZh = localeCalls[0]?.zhDict ?? {};
modeChecks.push(['the registered dictionary carries every mode key in English and Chinese',
  MODE_KEYS.every((key) => typeof registeredEn[key] === 'string' && registeredEn[key] !== ''
    && typeof registeredZh[key] === 'string' && registeredZh[key] !== ''),
  MODE_KEYS.filter((key) => registeredEn[key] === undefined || registeredZh[key] === undefined).join(',')]);
modeChecks.push(['locale/en.json and locale/zh.json both carry every mode key',
  MODE_KEYS.every((key) => typeof enJson[key] === 'string' && enJson[key] !== ''
    && typeof zhJson[key] === 'string' && zhJson[key] !== ''),
  MODE_KEYS.filter((key) => enJson[key] === undefined || zhJson[key] === undefined).join(',')]);
modeChecks.push(['the shipped locale files cannot drift from the strings the page registers',
  MODE_KEYS.every((key) => enJson[key] === registeredEn[key] && zhJson[key] === registeredZh[key]),
  MODE_KEYS.filter((key) => enJson[key] !== registeredEn[key] || zhJson[key] !== registeredZh[key]).join(','),
]);

// -- theme tokens: the chip's own inline styles, not just the file -----------
modeReset();
const modeTokens = [...new Set(
  [...JSON.stringify(modeRender({ mode: { mode: 'hard' } })).matchAll(/--dsw-[a-z0-9-]+/gi)]
    .map((match) => match[0]),
)];
modeChecks.push(['every theme token the chip renders is a published token',
  modeTokens.length > 0 && modeTokens.every((token) => LEGAL_TOKENS.has(token)),
  modeTokens.join(', ')]);

for (const [label, ok, detail] of modeChecks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok && detail !== undefined) console.log(`        ${detail}`);
  ok ? passed++ : failed++;
}

console.log('\nRESULT: ' + (failed === 0 ? 'PASS' : `FAIL (${failed})`));
console.log(`TALLY: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
