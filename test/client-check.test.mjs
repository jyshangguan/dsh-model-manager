/**
 * Behavioural check of the client half's "Model check" section.
 *
 * No DOM is emulated: the client half is loaded through the same fake module
 * loader the structure suite uses, React is a stub that records hooks into
 * slots (so the section's own state survives a re-render), and `fetch` is a
 * mock. Together those are enough to pin the host contract — the POST route,
 * its bodies (the free config read vs. a probe), the probe-row mapping, the
 * default selection, and the exact write operations the input-modality editor
 * emits for each supported settings layout. Appearance is NOT claimed here.
 *
 * The probe poll delay is forced to zero: the enable-and-probe loop otherwise
 * waits 500 ms between attempts, which a test must never do for real.
 */
import { CLIENT } from './paths.mjs';

let captured;
globalThis.window = { __ModuleLoader__: { load(def) { captured = def; } } };
await import('file://' + CLIENT + '?t=' + Date.now());

// ---- React stub with real state slots --------------------------------------
// The structure suite's stub returns the initial state forever; this one keeps
// slot values and writes them back through the setter, so a click that calls
// setState is visible on the next render.
const hookSlots = [];
let hookCursor = 0;
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useSyncExternalStore: (subscribe, getSnapshot) => {
    hookCursor += 1;
    return getSnapshot();
  },
  useState(initial) {
    const index = hookCursor;
    hookCursor += 1;
    if (!(index in hookSlots)) hookSlots[index] = typeof initial === 'function' ? initial() : initial;
    const set = (value) => {
      hookSlots[index] = typeof value === 'function' ? value(hookSlots[index]) : value;
    };
    return [hookSlots[index], set];
  },
  useMemo: (fn) => {
    hookCursor += 1;
    return fn();
  },
};

const exported = captured.factory((name) => {
  if (name === 'react') return reactStub;
  throw new Error(`client half required a non-React module: ${name}`);
});

// ---- fetch mock ------------------------------------------------------------
const fetchCalls = [];
let fetchHandler = async () => ({ ok: true, status: 200, json: async () => ({}) });
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url, init });
  return fetchHandler(url, init);
};
const postedBodies = () => fetchCalls.map((call) => {
  try {
    return JSON.parse(call.init?.body ?? '{}');
  } catch {
    return {};
  }
});

// ---- tree helpers ----------------------------------------------------------
const walkTree = (node, out = []) => {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) walkTree(item, out);
    return out;
  }
  out.push(node);
  walkTree(node.children, out);
  return out;
};
const findNode = (tree, predicate) => walkTree(tree).find(predicate);
const byLabel = (tree, type, label) => findNode(tree,
  (node) => node.type === type && node.props?.['aria-label'] === label);
const buttonByLabel = (tree, label) => byLabel(tree, 'button', label);
const inputByLabel = (tree, label) => byLabel(tree, 'input', label);
const checkSelect = (tree) => byLabel(tree, 'select', 'dsh-model-manager.checkSelect');

/**
 * Render with the named sections expanded (or all three when none is given).
 * Sections are collapsed by default, so a test that asserts on section
 * content must first unfold it — the same click a user makes.
 */
const renderOpen = (mounted, ...sections) => {
  let tree = mounted.render();
  const wanted = sections.length > 0 ? sections
    : ['sectionConfig', 'sectionUsage', 'checkTitle'];
  for (const section of wanted) {
    const button = buttonByLabel(tree, `dsh-model-manager.${section}`);
    if (button !== undefined && button.props?.['aria-expanded'] === false) {
      button.props.onClick();
      tree = mounted.render();
    }
  }
  return tree;
};
const json = (node) => JSON.stringify(node ?? null);

// ---- mount -----------------------------------------------------------------
const PLUGIN_STATE = {
  status: 'ready',
  writable: true,
  revision: 7,
  value: { enabled: true, strategy: { mode: 'hybrid' }, roles: {} },
};

/** The locale dicts of the most recent mount, for the key-contract checks. */
let lastLocale;

/**
 * Apply the client half against a fake context and hand back a renderer for the
 * Settings card plus every write the input editor performed.
 *
 * `providers` is what `listConfigurableProviders` returns (each carrying
 * settingsNs/settingsPath), `models[provider]` what `discoverModels` returns
 * (metadata and modality hints only), `catalogGroups` what the host
 * `models.catalog()` returns (`sessionGroups` is kept as an alias for older
 * tests), and `forms[ns].snapshot` the provider form snapshot the editor
 * reads. When no explicit catalog is supplied, the tests' directory models
 * stand in for it so the many non-catalog tests still get pickers. Passing
 * `legacyCatalog: true` drops the modern namespace to exercise the old
 * `session.modelCatalog()` spelling. A `forms[ns].mutate` function runs after
 * the call is recorded, so a test can
 * flip the snapshot the way a real write does.
 */
async function mount(config) {
  hookSlots.length = 0;
  hookCursor = 0;
  const registrations = [];
  const formGets = [];
  const mutateCalls = [];
  const pluginMutateCalls = [];
  const forms = config.forms ?? {};
  const providerName = (id) => {
    const found = (config.providers ?? []).find((provider) => provider?.provider === id);
    return typeof found?.displayName === 'string' && found.displayName !== '' ? found.displayName : id;
  };
  const catalogGroups = config.catalogGroups ?? config.sessionGroups
    ?? Object.entries(config.models ?? {}).map(([id, models]) => ({
      id,
      name: providerName(id),
      models,
    }));
  const services = {
    configForms: {
      get(ns) {
        formGets.push(ns);
        // The plugin's own row form is deliberately absent: the card is driven
        // through its `form` prop, as the Plugins page does.
        if (ns === 'model-manager' || forms[ns] === undefined) return undefined;
        const record = forms[ns];
        return {
          getSnapshot: () => record.snapshot,
          subscribe: () => () => {},
          mutate: async (ops, revision) => {
            mutateCalls.push({ ns, ops, revision });
            return typeof record.mutate === 'function' ? record.mutate(ops, revision) : true;
          },
        };
      },
      whileServed: () => undefined,
    },
  };
  const remote = {
    $on: () => () => {},
    llm: {
      listConfigurableProviders: async () => ({ ok: true, value: config.providers ?? [] }),
      discoverModels: async (ns, request) => {
        // A config-declared pi-ai provider has no installed catalog, so the
        // llm discovery REFUSES it instead of answering from knowledge —
        // the exact live behaviour behind the form-probe fallback.
        if ((config.discoverRefuses ?? []).includes(request?.provider)) {
          return { ok: false, error: { code: 'llm/model-discovery-rejected', message: 'pi-ai ships no catalog' } };
        }
        return {
          ok: true,
          value: (config.models ?? {})[request?.provider] ?? [],
        };
      },
    },
    session: {
      modelCatalog: async () => ({
        ok: true,
        value: { groups: config.legacyCatalog === true ? catalogGroups : [], failures: [] },
      }),
    },
  };
  if (config.legacyCatalog !== true) {
    remote.models = {
      catalog: async () => ({ ok: true, value: { groups: catalogGroups, failures: [] } }),
    };
  }
  const ctx = {
    effect: (fn) => { const disposer = fn(); return () => { if (typeof disposer === 'function') disposer(); }; },
    inject(deps, cb) {
      const scoped = Object.create(ctx);
      for (const dep of deps) scoped[dep] = services[dep];
      return cb(scoped);
    },
    locale: {
      register: (ns, dicts) => {
        lastLocale = { ns, en: Object.keys(dicts.en ?? {}), zh: Object.keys(dicts.zh ?? {}) };
        return () => {};
      },
      // Values carry their namespace so an assertion can name the key it saw.
      // A parameterized string appends its values, so the source line of the
      // declared block is assertable too.
      bind: (ns) => (key, params) => {
        const base = `${ns}.${key}`;
        if (params === undefined) return base;
        return `${base}(${Object.values(params).map((value) => String(value)).join(',')})`;
      },
    },
    slots: {
      inject: (name, cb) => (name === 'settings.section' ? cb() : () => {}),
      register: (options, Component) => { registrations.push({ options, Component }); return () => {}; },
    },
    remote,
  };
  exported.apply(ctx);
  await new Promise((resolve) => setTimeout(resolve, 25));
  const Component = registrations.find((registration) => registration.options?.id === 'model-manager')?.Component;
  const render = () => {
    if (Component === undefined) throw new Error('settings card was not registered');
    hookCursor = 0;
    return Component({
      // The card's own row form: the delete flow's role cleanup writes through
      // this exact path, so its operations must be observable here.
      form: {
        state: config.pluginState ?? PLUGIN_STATE,
        mutate: async (ops, revision) => {
          pluginMutateCalls.push({ ops, revision });
          return typeof config.pluginMutate === 'function' ? config.pluginMutate(ops) : true;
        },
      },
    });
  };
  return { render, mutateCalls, formGets, pluginMutateCalls };
}

let passed = 0;
let failed = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok && detail !== undefined) console.log(`        ${detail}`);
  ok ? (passed += 1) : (failed += 1);
};

const PI_AI_PROVIDER = {
  provider: 'pkucorpus',
  displayName: 'PKU Corpus',
  settingsNs: 'llm-pi-ai',
  settingsPath: ['providers', 'pkucorpus'],
};
const DEEPSEEK_PROVIDER = {
  provider: 'pkucorpus',
  displayName: 'PKU Corpus',
  settingsNs: 'llm-deepseek',
  settingsPath: ['providers', 'pkucorpus'],
};
/** The plain "m1 with no explicit input field" setup most cases need. */
const piSnapshot = (model = { id: 'm1' }) => ({
  status: 'ready',
  writable: true,
  revision: 5,
  value: { providers: { pkucorpus: { models: [model] } } },
});
const piMount = (extra = {}) => mount({
  providers: [PI_AI_PROVIDER],
  models: { pkucorpus: [{ id: 'm1', inputModalities: ['text'] }] },
  forms: { 'llm-pi-ai': { snapshot: piSnapshot() } },
  ...extra,
});
const jsonOk = (body) => async () => ({ ok: true, status: 200, json: async () => body });

// ---- 1. the one-click probe: body, declared block and row states -----------
console.log('1. one click: probe body, declared block, no separate check control');
{
  const mounted = await piMount();
  fetchCalls.length = 0;
  fetchHandler = jsonOk({
    provider: 'pkucorpus',
    model: 'm1',
    registered: true,
    advertised: true,
    declared: { status: 'declared', modalities: ['text'], detail: 'NO_ADAPTER' },
    modalities: ['text'],
    // One round trip carries the declared facts AND both probe results.
    probes: {
      text: { status: 'ok', latencyMs: 7 },
      image: { status: 'skipped', reason: 'image-not-enabled' },
    },
  });

  let tree = renderOpen(mounted);
  check('the live-ping control is gone',
    inputByLabel(tree, 'dsh-model-manager.checkLive') === undefined
      && findNode(tree, (node) => String(node.props?.['aria-label'] ?? '').includes('checkLive')) === undefined);
  check('the separate check control is gone',
    buttonByLabel(tree, 'dsh-model-manager.checkRun') === undefined);
  const run = buttonByLabel(tree, 'dsh-model-manager.probeRun');
  check('ONE probe button sits beside the model select — no per-modality, no enable flow',
    run !== undefined
      && buttonByLabel(tree, 'dsh-model-manager.probeText') === undefined
      && buttonByLabel(tree, 'dsh-model-manager.probeImage') === undefined
      && buttonByLabel(tree, 'dsh-model-manager.probeEnableImage') === undefined);
  check('both probe rows start untested',
    json(tree).includes('dsh-model-manager.probeNotRun'));

  await run.props.onClick();
  check('fetch is called on the check route',
    fetchCalls.length === 1 && fetchCalls[0].url === '/model-manager/api/check',
    JSON.stringify(fetchCalls.map((call) => call.url)));
  check('the probe is a POST of JSON',
    fetchCalls[0]?.init?.method === 'POST'
      && fetchCalls[0]?.init?.headers?.['content-type'] === 'application/json',
    JSON.stringify(fetchCalls[0]?.init?.headers));
  const body = postedBodies()[0] ?? {};
  check('the one click asks for BOTH probes — no free-read request exists',
    JSON.stringify(body) === JSON.stringify({
      provider: 'pkucorpus', model: 'm1', probes: { text: true, image: true },
    }),
    JSON.stringify(body));

  tree = mounted.render();
  const rendered = json(tree);
  check('the declared block reports registered', rendered.includes('dsh-model-manager.checkRegistered: ✓'));
  check('the declared block reports advertised', rendered.includes('dsh-model-manager.checkAdvertised: ✓'));
  check('the declared block shows the declared modalities as "text"',
    rendered.includes('dsh-model-manager.checkDeclaredInputs: text'));
  check('the config-only note renders', rendered.includes('dsh-model-manager.checkConfigOnlyNote'));
  check('the source line names the inherited provider default',
    rendered.includes('dsh-model-manager.checkDeclaredSource(dsh-model-manager.checkSourceDefault)'),
    rendered.slice(rendered.indexOf('checkDeclaredSource'), rendered.indexOf('checkDeclaredSource') + 120));
  check('the cost hint names the probe cost once',
    rendered.includes('dsh-model-manager.checkFreeHint'));
  check('the text row shows the ok probe from the same response',
    rendered.includes('dsh-model-manager.probeOk（7 ms）'));
  check('the image row shows the skipped reason from the response',
    rendered.includes('dsh-model-manager.probeSkipped: dsh-model-manager.probeReasonImageNotEnabled'));
  check('no verdict wording is rendered at all', !rendered.includes('checkVerdict'));
}

// An explicit per-model entry is the declared value's source.
{
  const mounted = await piMount({
    forms: { 'llm-pi-ai': { snapshot: piSnapshot({ id: 'm1', input: ['text'] }) } },
  });
  fetchCalls.length = 0;
  fetchHandler = jsonOk({
    provider: 'pkucorpus', model: 'm1', registered: true, advertised: true,
    declared: { status: 'declared', modalities: ['text'] },
  });
  let tree = renderOpen(mounted);
  await buttonByLabel(tree, 'dsh-model-manager.probeRun').props.onClick();
  tree = mounted.render();
  check('an explicit entry makes the source the model entry',
    json(tree).includes('dsh-model-manager.checkSourceEntry'));
  check('an explicit entry shows its saved value',
    json(tree).includes('dsh-model-manager.current: text'));
}

// `unknown` is the adapter-declares-nothing case, and it must not read as a
// capability claim.
{
  const mounted = await piMount();
  fetchCalls.length = 0;
  fetchHandler = jsonOk({
    provider: 'pkucorpus', model: 'm1', registered: true, advertised: true,
    declared: { status: 'unknown', modalities: null },
    probes: { text: { status: 'ok', latencyMs: 3 }, image: { status: 'skipped', reason: 'image-not-enabled' } },
  });
  let tree = renderOpen(mounted);
  await buttonByLabel(tree, 'dsh-model-manager.probeRun').props.onClick();
  tree = mounted.render();
  const rendered = json(tree);
  check('an unknown declaration says the adapter declares nothing',
    rendered.includes('dsh-model-manager.checkDeclaredInputs: dsh-model-manager.checkSourceUnknown')
      && rendered.includes('dsh-model-manager.checkSourceUnknown'));
}

// ---- 2. write-op shapes per settings layout --------------------------------
console.log('\n2. input-modality write operations');

// (a) pi-ai with an explicit models entry: the entry's `input` is the target.
{
  const mounted = await mount({
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1', inputModalities: ['text'] }] },
    forms: { 'llm-pi-ai': { snapshot: { status: 'ready', writable: true, revision: 5, value: { providers: { pkucorpus: { models: [{ id: 'm1' }] } } } } } },
  });
  const tree = renderOpen(mounted);
  const image = inputByLabel(tree, 'dsh-model-manager.checkInputImage');
  check('pi-ai models entry: image checkbox exists', image !== undefined);
  await image.props.onChange({ target: { checked: true } });
  const expected = [{
    op: 'set',
    path: ['providers', 'pkucorpus', 'models', '0', 'input'],
    value: ['text', 'image'],
  }];
  check('pi-ai models entry: checks image with one set op',
    mounted.mutateCalls.length === 1
      && mounted.mutateCalls[0].ns === 'llm-pi-ai'
      && mounted.mutateCalls[0].revision === 5
      && JSON.stringify(mounted.mutateCalls[0].ops) === JSON.stringify(expected),
    JSON.stringify(mounted.mutateCalls));
}

// (b) pi-ai builtin provider (no models list): one object-level override op.
{
  const mounted = await mount({
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1' }] },
    forms: { 'llm-pi-ai': { snapshot: { status: 'ready', writable: true, revision: 2, value: { providers: { pkucorpus: {} } } } } },
  });
  const tree = renderOpen(mounted);
  const image = inputByLabel(tree, 'dsh-model-manager.checkInputImage');
  check('pi-ai builtin: image checkbox exists', image !== undefined);
  await image.props.onChange({ target: { checked: true } });
  const expected = [{
    op: 'set',
    path: ['providers', 'pkucorpus', 'modelOverrides', 'm1'],
    value: { input: ['text', 'image'] },
  }];
  check('pi-ai builtin: writes the override as one object-level set',
    mounted.mutateCalls.length === 1
      && JSON.stringify(mounted.mutateCalls[0].ops) === JSON.stringify(expected),
    JSON.stringify(mounted.mutateCalls));
}

// (c) deepseek with an explicit models entry: inputModalities set, plus the two
// image budgets unset when image is removed (stock DSH validation requires it).
{
  const mounted = await mount({
    providers: [DEEPSEEK_PROVIDER],
    models: { pkucorpus: [{ id: 'm1', inputModalities: ['text', 'image'] }] },
    forms: {
      'llm-deepseek': {
        snapshot: {
          status: 'ready',
          writable: true,
          revision: 9,
          value: {
            providers: {
              pkucorpus: {
                models: [{
                  id: 'm1',
                  inputModalities: ['text', 'image'],
                  imagePixelBudget: 1000,
                  imageMaxBytes: 2000,
                }],
              },
            },
          },
        },
      },
    },
  });
  const tree = renderOpen(mounted);
  const image = inputByLabel(tree, 'dsh-model-manager.checkInputImage');
  check('deepseek entry: image starts checked', image?.props?.checked === true);
  await image.props.onChange({ target: { checked: false } });
  const expected = [
    { op: 'set', path: ['providers', 'pkucorpus', 'models', '0', 'inputModalities'], value: ['text'] },
    { op: 'unset', path: ['providers', 'pkucorpus', 'models', '0', 'imagePixelBudget'] },
    { op: 'unset', path: ['providers', 'pkucorpus', 'models', '0', 'imageMaxBytes'] },
  ];
  check('deepseek entry: unchecking image clears the modality and both budgets',
    mounted.mutateCalls.length === 1
      && JSON.stringify(mounted.mutateCalls[0].ops) === JSON.stringify(expected),
    JSON.stringify(mounted.mutateCalls));
}

// (d) an unknown namespace is never guessed: read-only plus the YAML hint.
{
  const mounted = await mount({
    providers: [{ provider: 'acme', displayName: 'Acme', settingsNs: 'llm-acme', settingsPath: ['providers', 'acme'] }],
    models: { acme: [{ id: 'm1' }] },
    forms: {},
  });
  const tree = renderOpen(mounted);
  const rendered = json(tree);
  check('unknown layout: no write is attempted', mounted.mutateCalls.length === 0,
    JSON.stringify(mounted.mutateCalls));
  check('unknown layout: the read-only notice renders',
    rendered.includes('dsh-model-manager.checkInputReadOnly'));
  check('unknown layout: the YAML hint renders',
    rendered.includes('dsh-model-manager.checkYamlHint'));
  check('unknown layout: no modality checkbox is offered',
    inputByLabel(tree, 'dsh-model-manager.checkInputImage') === undefined);
  check('unknown layout: the probe button is still offered (detection needs no layout)',
    buttonByLabel(tree, 'dsh-model-manager.probeRun') !== undefined);
}

// ---- 3. the one-click probe and its row mapping ---------------------------
console.log('\n3. probes: one click, both rows');
{
  // 检测就是检测: one button, one POST, both probes. The host runs the text
  // ping as the image probe's baseline, so both keys travel together.
  const mounted = await piMount();
  fetchCalls.length = 0;
  fetchHandler = jsonOk({
    provider: 'pkucorpus', model: 'm1',
    probes: {
      text: { status: 'ok', latencyMs: 412 },
      image: { status: 'skipped', reason: 'image-not-enabled' },
    },
  });
  let tree = renderOpen(mounted);
  await buttonByLabel(tree, 'dsh-model-manager.probeRun').props.onClick();
  check('the one click posts BOTH probes',
    fetchCalls.length === 1
      && JSON.stringify(postedBodies()[0]) === JSON.stringify({
        provider: 'pkucorpus', model: 'm1', probes: { text: true, image: true },
      }),
    JSON.stringify(postedBodies()));
  tree = mounted.render();
  check('an ok probe renders 通过（N ms）',
    json(tree).includes('dsh-model-manager.probeOk（412 ms）'));
  check('the skipped image row maps its reason',
    json(tree).includes('dsh-model-manager.probeSkipped: dsh-model-manager.probeReasonImageNotEnabled'));

  fetchHandler = jsonOk({
    probes: {
      text: { status: 'error', detail: 'E_TIMEOUT' },
      image: { status: 'ignored', detail: 'the endpoint accepted the request but did not count the image' },
    },
  });
  await buttonByLabel(tree, 'dsh-model-manager.probeRun').props.onClick();
  tree = mounted.render();
  check('an error probe renders 失败：CODE',
    json(tree).includes('dsh-model-manager.probeFailed: E_TIMEOUT'));
  check('an IGNORED image renders its own warn chip with the host detail',
    json(tree).includes('dsh-model-manager.probeIgnored: the endpoint accepted the request but did not count the image'));

  for (const [reason, key] of [
    ['no-attachments', 'probeReasonNoAttachments'],
    ['route-unresolved', 'probeReasonRouteUnresolved'],
  ]) {
    fetchHandler = jsonOk({ probes: { text: { status: 'skipped', reason, detail: 'why' }, image: {} } });
    await buttonByLabel(tree, 'dsh-model-manager.probeRun').props.onClick();
    tree = mounted.render();
    check(`a skipped probe maps "${reason}" through its vocabulary`,
      json(tree).includes(`dsh-model-manager.probeSkipped: dsh-model-manager.${key}`),
      JSON.stringify(json(tree).match(/probeSkipped[^"]*/)));
  }

  fetchHandler = jsonOk({ probes: { text: { status: 'skipped', detail: 'vendor said no' }, image: {} } });
  await buttonByLabel(tree, 'dsh-model-manager.probeRun').props.onClick();
  tree = mounted.render();
  check('an unknown skip reason falls back to the detail string',
    json(tree).includes('dsh-model-manager.probeSkipped: vendor said no'));

  // Detection never writes config: the probe click must not touch any form.
  check('the probe click performs no settings write',
    mounted.mutateCalls.length === 0, JSON.stringify(mounted.mutateCalls));
}

// ---- 4. default selection --------------------------------------------------
console.log('\n4. default selection and option ordering');
{
  // The host catalog sorts a provider with no directory entry first. The
  // configured role route still wins the default selection, because only it
  // resolves to a settings layout and stays editable rather than read-only.
  const sessionGroups = [
    { id: 'aaa-session-only', name: 'Session Only', models: [{ id: 'x1' }] },
    { id: 'pkucorpus', name: 'PKU Corpus', models: [{ id: 'm1' }] },
  ];
  const configured = await mount({
    pluginState: {
      status: 'ready',
      writable: true,
      revision: 7,
      value: {
        enabled: true,
        strategy: { mode: 'hybrid' },
        roles: { main: { models: [{ provider: 'pkucorpus', model: 'm1' }] } },
      },
    },
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1', inputModalities: ['text'] }] },
    sessionGroups,
    forms: { 'llm-pi-ai': { snapshot: piSnapshot() } },
  });
  let tree = renderOpen(configured);
  const select = checkSelect(tree);
  check('the default is the configured route, not the session catalog’s first group',
    select?.props?.value === 'pkucorpus\u0000m1', String(select?.props?.value));
  check('the default route’s editor is editable, not read-only',
    inputByLabel(tree, 'dsh-model-manager.checkInputImage') !== undefined
      && !json(tree).includes('dsh-model-manager.checkInputReadOnly'),
    JSON.stringify(json(tree).slice(0, 200)));
  const groups = (select?.children ?? []).filter((child) => child?.type === 'optgroup');
  check('the check select follows the host model catalog’s provider order',
    groups[0]?.props?.label === 'Session Only' && groups[1]?.props?.label === 'PKU Corpus',
    JSON.stringify(groups.map((group) => group.props?.label)));

  // With no role routes at all, the host catalog's first model is the default.
  const unconfigured = await mount({
    pluginState: { status: 'ready', writable: true, revision: 7, value: { enabled: true, roles: {} } },
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1', inputModalities: ['text'] }] },
    sessionGroups,
    forms: { 'llm-pi-ai': { snapshot: piSnapshot() } },
  });
  tree = renderOpen(unconfigured);
  check('no configured routes falls back to the first catalog model',
    checkSelect(tree)?.props?.value === 'aaa-session-only\u0000x1',
    String(checkSelect(tree)?.props?.value));
}

// ---- 4b. discovery-refused providers (the live 0.8.1 bug) -----------------
console.log('\n4b. a config-declared provider the llm discovery refuses');
{
  // Live facts this reproduces: pkucorpus is declared only in the profile
  // (no installed pi-ai catalog), so discoverModels refuses it and it never
  // reaches directoryGroups; the session catalog still lists its models but
  // carries no settingsNs. Before the form-probe fallback the roles loop
  // skipped every pkucorpus route, the default landed on the first builtin
  // provider, and the editor rendered read-only for the user's own models.
  const GOOGLE_VERTEX_PROVIDER = {
    provider: 'google-vertex',
    displayName: 'Google Vertex AI',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'google-vertex'],
  };
  const refusedState = {
    status: 'ready',
    writable: true,
    revision: 7,
    value: {
      enabled: true,
      strategy: { mode: 'hybrid' },
      roles: { main: { models: [{ provider: 'pkucorpus', model: 'm1' }] } },
    },
  };
  const probed = await mount({
    pluginState: refusedState,
    providers: [GOOGLE_VERTEX_PROVIDER, PI_AI_PROVIDER],
    models: { 'google-vertex': [{ id: 'g1', inputModalities: ['text', 'image'] }] },
    discoverRefuses: ['pkucorpus'],
    sessionGroups: [
      { id: 'google-vertex', name: 'Google Vertex AI', models: [{ id: 'g1' }] },
      { id: 'pkucorpus', name: 'PKU Corpus', models: [{ id: 'm1' }] },
    ],
    forms: { 'llm-pi-ai': { snapshot: piSnapshot() } },
  });
  let tree = renderOpen(probed);
  check('the configured route wins even when discovery refuses the provider',
    checkSelect(tree)?.props?.value === 'pkucorpus\u0000m1',
    String(checkSelect(tree)?.props?.value));
  check('the probed layout makes the editor editable',
    inputByLabel(tree, 'dsh-model-manager.checkInputImage') !== undefined
      && !json(tree).includes('dsh-model-manager.checkInputReadOnly'),
    json(tree).slice(0, 160));
  check('the probe asked the llm-pi-ai namespace for its form',
    probed.formGets.includes('llm-pi-ai'),
    JSON.stringify(probed.formGets));

  // Without a served llm-pi-ai form the probe yields nothing and the default
  // degrades to the first directory-backed model — readable, never a crash.
  const formless = await mount({
    pluginState: refusedState,
    providers: [GOOGLE_VERTEX_PROVIDER, PI_AI_PROVIDER],
    models: { 'google-vertex': [{ id: 'g1', inputModalities: ['text', 'image'] }] },
    discoverRefuses: ['pkucorpus'],
    sessionGroups: [
      { id: 'google-vertex', name: 'Google Vertex AI', models: [{ id: 'g1' }] },
      { id: 'pkucorpus', name: 'PKU Corpus', models: [{ id: 'm1' }] },
    ],
  });
  tree = renderOpen(formless);
  check('without a provider form the default degrades to the first catalog model',
    checkSelect(tree)?.props?.value === 'google-vertex\u0000g1',
    String(checkSelect(tree)?.props?.value));
  check('the degraded card still renders without throwing',
    byLabel(tree, 'select', 'dsh-model-manager.checkSelect') !== undefined,
    json(tree).slice(0, 120));
}

// ---- 4c. the host catalog alone feeds the option lists ---------------------
console.log('\n4c. dormant directory providers stay out of the model pickers');
{
  const DORMANT_BUILTIN = {
    provider: 'dormant-builtin',
    displayName: 'Dormant Builtin',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'dormant-builtin'],
  };
  const dormantState = {
    status: 'ready',
    writable: true,
    revision: 7,
    value: { enabled: true, roles: {} },
  };
  const optionValues = (select) => {
    const values = [];
    const visit = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (node.type === 'option') values.push({ value: node.props?.value, text: node.children });
      visit(node.children);
    };
    visit(select?.children);
    return values;
  };
  const addSelectOf = (tree) => findNode(tree, (node) => node.type === 'select'
    && String(node.props?.['aria-label'] ?? '').startsWith('dsh-model-manager.roleMain'));
  const OUR_MODELS = {
    pkucorpus: [{ id: 'm1', inputModalities: ['text', 'image'] }],
    'dormant-builtin': [{ id: 'foreign-model', inputModalities: ['text'] }],
  };
  const OUR_CATALOG = [{
    id: 'pkucorpus',
    name: 'PKU Corpus',
    models: [{ id: 'm1', name: 'm1' }],
  }];
  const mounted = await mount({
    pluginState: dormantState,
    // The directory lists the user's provider AND a dormant installed catalog
    // provider with its own models — the exact listConfigurableProviders shape
    // that used to be published as the selectable catalog.
    providers: [PI_AI_PROVIDER, DORMANT_BUILTIN],
    models: OUR_MODELS,
    // The host catalog only lists the user's configured provider.
    catalogGroups: OUR_CATALOG,
    forms: { 'llm-pi-ai': { snapshot: piSnapshot() } },
  });
  const tree = renderOpen(mounted, 'sectionConfig', 'checkTitle');
  const roleOptions = optionValues(addSelectOf(tree));
  check('a role picker offers the catalog model, not the dormant provider’s model',
    roleOptions.some((option) => option.value === 'pkucorpus\u0000m1')
      && !roleOptions.some((option) => option.value === 'dormant-builtin\u0000foreign-model'),
    JSON.stringify(roleOptions.map((option) => option.value)));
  const checkOptions = optionValues(checkSelect(tree));
  check('the model check picker also excludes the dormant provider',
    checkOptions.some((option) => option.value === 'pkucorpus\u0000m1')
      && !checkOptions.some((option) => option.value === 'dormant-builtin\u0000foreign-model'),
    JSON.stringify(checkOptions.map((option) => option.value)));
  check('a catalog model keeps its directory modality hint on the check select',
    checkOptions.find((option) => option.value === 'pkucorpus\u0000m1')?.text?.join?.('').includes('m1 · text,image') === true,
    JSON.stringify(checkOptions.find((option) => option.value === 'pkucorpus\u0000m1')?.text));

  // Older hosts: no `remote.models` namespace. The legacy session catalog (when
  // a session is open) still feeds the pickers, and the directory still cannot
  // add a model of its own.
  const legacy = await mount({
    pluginState: dormantState,
    legacyCatalog: true,
    providers: [PI_AI_PROVIDER, DORMANT_BUILTIN],
    models: OUR_MODELS,
    catalogGroups: OUR_CATALOG,
    forms: { 'llm-pi-ai': { snapshot: piSnapshot() } },
  });
  const legacyOptions = optionValues(addSelectOf(renderOpen(legacy, 'sectionConfig')));
  check('the legacy session catalog still fills the pickers on older hosts',
    legacyOptions.some((option) => option.value === 'pkucorpus\u0000m1')
      && !legacyOptions.some((option) => option.value === 'dormant-builtin\u0000foreign-model'),
    JSON.stringify(legacyOptions.map((option) => option.value)));
}

// ---- 5. detection never writes config --------------------------------------
console.log('\n5. one-click detection on a text-only config');
{
  // A text-only config: the image probe is gated (skipped, with its reason),
  // the text probe answers, and NOTHING writes the provider form — enabling
  // image input belongs to the editor below, not to detection.
  const snapshot = piSnapshot();
  const mounted = await mount({
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1', inputModalities: ['text'] }] },
    forms: {
      'llm-pi-ai': {
        snapshot,
        // A canary: any accidental config write would land here.
        mutate: async () => {
          snapshot.value = { providers: { pkucorpus: { models: [{ id: 'm1', input: ['text', 'image'] }] } } };
          return true;
        },
      },
    },
  });
  fetchCalls.length = 0;
  fetchHandler = jsonOk({
    probes: {
      text: { status: 'ok', latencyMs: 4 },
      image: { status: 'skipped', reason: 'image-not-enabled' },
    },
  });
  let tree = renderOpen(mounted);
  await buttonByLabel(tree, 'dsh-model-manager.probeRun').props.onClick();
  check('one POST carries both probes', fetchCalls.length === 1,
    `${fetchCalls.length} POSTs`);
  tree = mounted.render();
  const rendered = json(tree);
  check('the text row answers ok', rendered.includes('dsh-model-manager.probeOk（4 ms）'));
  check('the gated image row says the config declares no image',
    rendered.includes('dsh-model-manager.probeSkipped: dsh-model-manager.probeReasonImageNotEnabled'));
  check('detection performs NO settings write', mounted.mutateCalls.length === 0,
    JSON.stringify(mounted.mutateCalls));
}
// ---- 6. save messaging -----------------------------------------------------
console.log('\n6. editor save messaging');
{
  const mounted = await piMount();
  const tree = renderOpen(mounted);
  check('an omitted field says it inherits the provider default',
    json(tree).includes('dsh-model-manager.checkSavedInherited(text)'),
    json(tree).match(/checkSavedInherited[^"]*/)?.[0]);
  check('the write hint sits under the checkboxes',
    json(tree).includes('dsh-model-manager.checkSavedHint'));
  await inputByLabel(tree, 'dsh-model-manager.checkInputImage').props.onChange({ target: { checked: true } });
  const rendered = json(renderOpen(mounted));
  check('a successful write reports the patch file',
    rendered.includes('dsh-model-manager.checkSavedFile'));
  check('the old "re-run the check" status is gone',
    !rendered.includes('"dsh-model-manager.checkSaved"'));
}

// ---- 6b. delete a custom model --------------------------------------------
console.log('\n6b. delete a custom model from the options');
{
  // A custom model referenced by two roles: deleting it removes the entry
  // from the provider's models list AND rewrites the referencing roles, so no
  // "(not in catalog)" ghost survives in any model option.
  const pluginState = {
    status: 'ready',
    writable: true,
    revision: 7,
    value: {
      enabled: true,
      roles: {
        main: { models: [{ provider: 'pkucorpus', model: 'm1' }, { provider: 'pkucorpus', model: 'm2' }] },
        vision: { models: [{ provider: 'pkucorpus', model: 'm1' }] },
      },
    },
  };
  const mounted = await mount({
    pluginState,
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1' }, { id: 'm2' }] },
    forms: {
      'llm-pi-ai': {
        snapshot: {
          status: 'ready', writable: true, revision: 5,
          value: { providers: { pkucorpus: { models: [{ id: 'm1' }, { id: 'm2' }] } } },
        },
      },
    },
  });
  let tree = renderOpen(mounted);
  const deleteButton = () => buttonByLabel(tree, 'dsh-model-manager.checkDeleteModel');
  const confirmButton = () => buttonByLabel(tree, 'dsh-model-manager.checkDeleteConfirm');
  check('an entry target offers the delete control', deleteButton() !== undefined);

  // First click only arms: no write of any kind happens.
  await deleteButton().props.onClick();
  tree = mounted.render();
  check('the first click arms instead of deleting',
    confirmButton() !== undefined && deleteButton() === undefined);
  check('arming performs no write',
    mounted.mutateCalls.length === 0 && mounted.pluginMutateCalls.length === 0,
    JSON.stringify(mounted.mutateCalls) + JSON.stringify(mounted.pluginMutateCalls));

  await confirmButton().props.onClick();
  tree = mounted.render();
  check('the provider write removes the model entry by array-index unset',
    mounted.mutateCalls.length === 1
      && JSON.stringify(mounted.mutateCalls[0].ops) === JSON.stringify([{
        op: 'unset',
        path: ['providers', 'pkucorpus', 'models', '0'],
      }]),
    JSON.stringify(mounted.mutateCalls));
  check('both referencing roles are rewritten without the model',
    mounted.pluginMutateCalls.length === 2
      && JSON.stringify(mounted.pluginMutateCalls[0].ops) === JSON.stringify([{
        op: 'set', path: ['roles', 'main', 'models'],
        value: [{ provider: 'pkucorpus', model: 'm2' }],
      }])
      && JSON.stringify(mounted.pluginMutateCalls[1].ops) === JSON.stringify([{
        op: 'set', path: ['roles', 'vision', 'models'],
        value: [],
      }]),
    JSON.stringify(mounted.pluginMutateCalls));
  check('the note states the delete and the cleaned references',
    json(tree).includes('dsh-model-manager.checkDeleted(2)'),
    json(tree).match(/checkDeleted[^"]*/)?.[0] ?? 'no note');
  check('the control disarms after the delete',
    deleteButton() !== undefined && confirmButton() === undefined);

  // An armed control disarms when the selection changes.
  await deleteButton().props.onClick();
  tree = mounted.render();
  check('the delete control re-arms on demand', confirmButton() !== undefined);
  byLabel(tree, 'select', 'dsh-model-manager.checkSelect')
    ?.props?.onChange?.({ target: { value: 'pkucorpus\u0000m2' } });
  tree = mounted.render();
  check('a selection change disarms the delete control',
    deleteButton() !== undefined && confirmButton() === undefined);
}

{
  // No role references: exactly the provider write, and the note says so.
  const snapshot = piSnapshot();
  const mounted = await mount({
    pluginState: { status: 'ready', writable: true, revision: 7, value: { enabled: true, roles: {} } },
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1' }] },
    forms: { 'llm-pi-ai': { snapshot } },
  });
  let tree = renderOpen(mounted);
  await buttonByLabel(tree, 'dsh-model-manager.checkDeleteModel').props.onClick();
  tree = mounted.render();
  await buttonByLabel(tree, 'dsh-model-manager.checkDeleteConfirm').props.onClick();
  tree = mounted.render();
  check('an unreferenced model needs no role cleanup',
    mounted.pluginMutateCalls.length === 0
      && mounted.mutateCalls.length === 1,
    JSON.stringify([mounted.mutateCalls, mounted.pluginMutateCalls]));
  check('the note reports zero cleaned references',
    json(tree).includes('dsh-model-manager.checkDeleted(0)'),
    json(tree).match(/checkDeleted[^"]*/)?.[0] ?? 'no note');
}

{
  // A builtin provider's model has no deletable entry — only an override.
  const mounted = await mount({
    pluginState: { status: 'ready', writable: true, revision: 7, value: { enabled: true, roles: {} } },
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1' }] },
    forms: {
      'llm-pi-ai': {
        snapshot: {
          status: 'ready', writable: true, revision: 5,
          value: { providers: { pkucorpus: { modelOverrides: { m1: { input: ['text'] } } } } },
        },
      },
    },
  });
  const tree = renderOpen(mounted);
  check('an overrides target offers no delete control (the model is builtin)',
    buttonByLabel(tree, 'dsh-model-manager.checkDeleteModel') === undefined
      && inputByLabel(tree, 'dsh-model-manager.checkInputImage') !== undefined);
}

{
  // The agent default model is refused with an explanation, not deleted: the
  // `agent-default-model` row's fields are all volatile, so its form snapshot
  // is served and the card can tell exactly which route is the default.
  const mounted = await mount({
    pluginState: { status: 'ready', writable: true, revision: 7, value: { enabled: true, roles: {} } },
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1' }] },
    forms: {
      'llm-pi-ai': { snapshot: piSnapshot() },
      'agent-default-model': {
        snapshot: { status: 'ready', writable: true, revision: 1, value: { provider: 'pkucorpus', model: 'm1' } },
      },
    },
  });
  let tree = renderOpen(mounted);
  const button = buttonByLabel(tree, 'dsh-model-manager.checkDeleteModel');
  check('the default model still shows the delete control, disabled',
    button !== undefined && button.props?.disabled === true,
    JSON.stringify(button?.props?.disabled));
  check('the default-model refusal notice renders',
    json(tree).includes('dsh-model-manager.checkDeleteDefault'));
  // Even a forced arm+confirm must not write anything.
  await button.props.onClick();
  tree = mounted.render();
  await buttonByLabel(tree, 'dsh-model-manager.checkDeleteConfirm').props.onClick();
  check('deleting the default model performs no write of any kind',
    mounted.mutateCalls.length === 0 && mounted.pluginMutateCalls.length === 0,
    JSON.stringify([mounted.mutateCalls, mounted.pluginMutateCalls]));
}

{
  // A DIFFERENT default model leaves deletion untouched.
  const mounted = await mount({
    pluginState: { status: 'ready', writable: true, revision: 7, value: { enabled: true, roles: {} } },
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1' }] },
    forms: {
      'llm-pi-ai': { snapshot: piSnapshot() },
      'agent-default-model': {
        snapshot: { status: 'ready', writable: true, revision: 1, value: { provider: 'google-vertex', model: 'g1' } },
      },
    },
  });
  let tree = renderOpen(mounted);
  const button = buttonByLabel(tree, 'dsh-model-manager.checkDeleteModel');
  check('a non-default model deletes normally despite a served default form',
    button !== undefined && button.props?.disabled !== true,
    JSON.stringify(button?.props?.disabled));
  await button.props.onClick();
  tree = mounted.render();
  await buttonByLabel(tree, 'dsh-model-manager.checkDeleteConfirm').props.onClick();
  check('the delete went through',
    mounted.mutateCalls.length === 1
      && JSON.stringify(mounted.mutateCalls[0].ops) === JSON.stringify([{
        op: 'unset', path: ['providers', 'pkucorpus', 'models', '0'],
      }]),
    JSON.stringify(mounted.mutateCalls));
}

{
  // No agent-default-model form served: the card cannot tell, deletion stays
  // allowed (graceful degradation — every earlier 6b case runs exactly this).
  const mounted = await mount({
    pluginState: { status: 'ready', writable: true, revision: 7, value: { enabled: true, roles: {} } },
    providers: [PI_AI_PROVIDER],
    models: { pkucorpus: [{ id: 'm1' }] },
    forms: { 'llm-pi-ai': { snapshot: piSnapshot() } },
  });
  const tree = renderOpen(mounted);
  check('without a served default form the delete control stays enabled',
    buttonByLabel(tree, 'dsh-model-manager.checkDeleteModel')?.props?.disabled !== true);
  check('no default-model notice renders without the form',
    !json(tree).includes('dsh-model-manager.checkDeleteDefault'));
}

// ---- 6c. the three collapsible sections -----------------------------------
console.log('\n6c. collapsible sections: collapsed by default');
{
  const mounted = await piMount();
  let tree = mounted.render();
  const header = (label) => buttonByLabel(tree, `dsh-model-manager.${label}`);
  const hasControl = (label) => byLabel(tree, 'select', `dsh-model-manager.${label}`) !== undefined;
  const roleCanary = 'dsh-model-manager.roleMain — dsh-model-manager.addModel';

  check('all three headers render, COLLAPSED by default',
    header('sectionConfig') !== undefined
      && header('sectionUsage') !== undefined
      && header('checkTitle') !== undefined
      && header('sectionConfig')?.props?.['aria-expanded'] === false,
    JSON.stringify(['sectionConfig', 'sectionUsage', 'checkTitle']
      .map((k) => header(k) !== undefined)));
  check('a collapsed card renders no section controls',
    hasControl('pick') === false && hasControl('checkSelect') === false
      && byLabel(tree, 'select', roleCanary) === undefined,
    '');

  // Unfold 模型配置: the role editors appear.
  await header('sectionConfig').props.onClick();
  tree = mounted.render();
  check('unfolding 模型配置 reveals the role editors',
    byLabel(tree, 'select', roleCanary) !== undefined
      && header('sectionConfig')?.props?.['aria-expanded'] === true,
    '');
  check('the other sections stay collapsed',
    hasControl('pick') === false && hasControl('checkSelect') === false, '');

  // Unfold 使用方式: the routing controls appear.
  await header('sectionUsage').props.onClick();
  tree = mounted.render();
  check('unfolding 使用方式 reveals the routing controls',
    hasControl('pick') === true && hasControl('delegation') === true
      && hasControl('mode') === true,
    '');

  // Unfold 模型检查: the check select appears.
  await header('checkTitle').props.onClick();
  tree = mounted.render();
  check('unfolding 模型检查 reveals the check controls',
    hasControl('checkSelect') === true,
    '');

  // Fold 模型配置 back: its controls vanish; the others stay.
  await header('sectionConfig').props.onClick();
  tree = mounted.render();
  check('refolding 模型配置 removes only its controls',
    byLabel(tree, 'select', roleCanary) === undefined
      && hasControl('pick') === true && hasControl('checkSelect') === true,
    '');
}

// ---- 7. locale key contract ------------------------------------------------
console.log('\n7. locale keys');
{
  const removed = [
    'checkLive', 'checkLiveResult', 'checkVerdict', 'checkVerdictOk', 'checkVerdictUnregistered',
    'checkVerdictUnresolved', 'checkVerdictNoImages', 'checkVerdictUnknown', 'checkSaved',
    'probeText', 'probeImage', 'probeEnableImage', 'probeEnablePending', 'probeRevert', 'checkRun',
  ];
  const kept = [
    'checkTitle', 'checkSelect', 'checkRunning', 'checkRegistered', 'checkAdvertised',
    'checkModalities', 'checkInputEditor', 'checkInputText', 'checkInputImage', 'checkInputInherit',
    'checkInputReadOnly', 'checkYamlHint', 'checkNoRoute',
  ];
  const added = [
    'checkFreeHint', 'checkDeclaredTitle', 'checkDeclaredInputs', 'checkDeclaredSource',
    'checkSourceEntry', 'checkSourceDefault', 'checkSourceUnknown', 'checkConfigOnlyNote',
    'probeSection', 'probeRun', 'probeNotRun', 'probeOk', 'probeFailed', 'probeIgnored',
    'probeSkipped', 'probeReasonImageNotEnabled', 'probeReasonNoAttachments',
    'probeReasonRouteUnresolved', 'checkSavedFile',
    'checkSavedHint', 'checkSavedInherited',
    'checkDeleteModel', 'checkDeleteConfirm', 'checkDeleteDefault', 'checkDeleted',
    'sectionConfig', 'sectionConfigHint', 'sectionUsage', 'sectionUsageHint',
  ];
  const en = new Set(lastLocale?.en ?? []);
  const zh = new Set(lastLocale?.zh ?? []);
  check('en and zh carry an identical key set',
    en.size > 0 && JSON.stringify([...en].sort()) === JSON.stringify([...zh].sort()),
    `en ${en.size} / zh ${zh.size}`);
  check('the removed keys are gone from both dicts',
    removed.every((key) => !en.has(key) && !zh.has(key)),
    removed.filter((key) => en.has(key) || zh.has(key)).join(','));
  check('the kept keys remain in both dicts',
    kept.every((key) => en.has(key) && zh.has(key)),
    kept.filter((key) => !en.has(key) || !zh.has(key)).join(','));
  check('the new keys exist in both dicts',
    added.every((key) => en.has(key) && zh.has(key)),
    added.filter((key) => !en.has(key) || !zh.has(key)).join(','));
}

console.log('\nRESULT: ' + (failed === 0 ? 'PASS' : `FAIL (${failed})`));
console.log(`TALLY: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
