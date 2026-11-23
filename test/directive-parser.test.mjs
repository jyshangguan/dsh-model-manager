/**
 * Message-authored model directives: parsing, durable state folding, reference
 * splitting, and synchronous catalog resolution.
 *
 * Run: node test/directive-parser.test.mjs
 */
import { PLUGIN } from './paths.mjs';

const {
  modelDirectivesInMessages,
  normalizeDirectiveState,
  applyDirectivePatches,
  resolveModelDirective,
  directiveReferenceParts,
} = await import(PLUGIN);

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
const eq = (label, got, want) => {
  const actual = JSON.stringify(got);
  const expected = JSON.stringify(want);
  check(label, actual === expected, `got ${actual}; want ${expected}`);
};
const throws = (fn) => {
  try { fn(); return false; } catch { return true; }
};

const userText = (text, kind = 'user') => ({
  source: { kind },
  content: [{ type: 'text', text }],
});
/** Turn a parser exception into a failed assertion instead of ending the suite. */
const parseDirectives = (messages) => {
  try {
    return modelDirectivesInMessages(messages);
  } catch (error) {
    return { thrown: error?.stack ?? String(error) };
  }
};
const routeKey = (route) => `${route.provider}\u0000${route.model}`;
const snapshot = (routes, complete, configured = [], providers = routes.map((route) => route.provider)) => ({
  routes,
  providers: new Set(providers),
  configured: new Set(configured.map(routeKey)),
  complete,
});

// ===========================================================================
console.log('--- A. modelDirectivesInMessages ---');
// ===========================================================================

eq('A1  Chinese role-first assignments split at each role',
  parseDirectives([userText('这个任务的主模型请使用@kimi-k3.1-pro来执行，理解模型用@glm-5.3-prime来执行')]),
  [
    { role: 'main', reference: 'kimi-k3.1-pro' },
    { role: 'planning', reference: 'glm-5.3-prime' },
  ]);

eq('A2  English mention-first assignments keep their respective roles',
  parseDirectives([userText('Use @kimi-k3.1-pro as the main model and @glm-5.3-prime as the understanding model.')]),
  [
    { role: 'main', reference: 'kimi-k3.1-pro' },
    { role: 'planning', reference: 'glm-5.3-prime' },
  ]);

eq('A3  English role-first assignments keep their respective roles',
  parseDirectives([userText('Set the main model to @kimi-k3.1-pro and the planning model to @glm-5.3-prime.')]),
  [
    { role: 'main', reference: 'kimi-k3.1-pro' },
    { role: 'planning', reference: 'glm-5.3-prime' },
  ]);

eq('A4  Chinese execution and vision aliases are recognised',
  parseDirectives([userText('执行模型使用@exec-cn，视觉模型使用@vision-cn，图像识别模型使用@image-cn，图像模型使用@image-alt-cn')]),
  [
    { role: 'execution', reference: 'exec-cn' },
    { role: 'vision', reference: 'vision-cn' },
    { role: 'vision', reference: 'image-cn' },
    { role: 'vision', reference: 'image-alt-cn' },
  ]);

eq('A5  bare English execution and vision aliases are recognised',
  parseDirectives([userText('Set execution to @exec-bare and vision to @vision-bare.')]),
  [
    { role: 'execution', reference: 'exec-bare' },
    { role: 'vision', reference: 'vision-bare' },
  ]);

eq('A6  English execution-model and image-model aliases are recognised',
  parseDirectives([userText('Use @exec-long as the execution model and @vision-image as the image model.')]),
  [
    { role: 'execution', reference: 'exec-long' },
    { role: 'vision', reference: 'vision-image' },
  ]);

eq('A7  directives span text blocks and messages but ignore non-text blocks',
  parseDirectives([
    {
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'Use @block-main as the main model.' },
        { type: 'image', text: 'Use @image-block as the vision model.' },
        { type: 'text', text: 'Set the execution model to @block-execution.' },
      ],
    },
    userText('Use @block-planning as the planning model.'),
  ]),
  [
    { role: 'main', reference: 'block-main' },
    { role: 'execution', reference: 'block-execution' },
    { role: 'planning', reference: 'block-planning' },
  ]);

eq('A8  Chinese keep-previous prose creates no patches',
  parseDirectives([userText('请保持之前模型指定规则')]), []);
eq('A9  English keep-previous prose creates no patches',
  parseDirectives([userText('Keep the previous model assignments.')]), []);

eq('A10 explicit Chinese per-role clears produce clear patches',
  parseDirectives([userText('主模型取消固定，执行模型恢复自动路由')]),
  [{ role: 'main', clear: true }, { role: 'execution', clear: true }]);

eq('A11 explicit English per-role clears produce clear patches',
  parseDirectives([userText('Main model: clear the pin. Vision model: use automatic role routing.')]),
  [{ role: 'main', clear: true }, { role: 'vision', clear: true }]);

eq('A12 Chinese all-role clear expands to every role in canonical order',
  parseDirectives([userText('所有模型恢复自动路由')]),
  [
    { role: 'main', clear: true },
    { role: 'planning', clear: true },
    { role: 'execution', clear: true },
    { role: 'vision', clear: true },
  ]);

eq('A13 English all-role clear expands to every role in canonical order',
  parseDirectives([userText('Return to automatic routing for all models.')]),
  [
    { role: 'main', clear: true },
    { role: 'planning', clear: true },
    { role: 'execution', clear: true },
    { role: 'vision', clear: true },
  ]);

eq('A14 fenced code directives are ignored',
  parseDirectives([userText('```\nUse @fenced as the main model.\nSet the execution model to @also-fenced.\n```')]), []);
eq('A15 inline code directives are ignored',
  parseDirectives([userText('For example, `Use @inline as the main model.` is only an illustration.')]), []);
eq('A16 ordinary @file references create no patches',
  parseDirectives([userText('Review @src/index.js, @README.md, and @package.json before changing the implementation.')]), []);

eq('A17 non-user sources are not authoritative',
  ['assistant', 'model', 'tool', 'skill-invocation'].map((kind) =>
    parseDirectives([userText('Use @ghost as the main model.', kind)])),
  [[], [], [], []]);

eq('A18 Chinese negation after the role suppresses an assignment',
  parseDirectives([userText('主模型请不要使用@kimi-k3.1-pro')]), []);
eq('A19 English negated mention-first assignment is ignored',
  parseDirectives([userText("Do not use @kimi-k3.1-pro as the main model.")]), []);
eq('A20 English negated role-first assignment is ignored',
  parseDirectives([userText('Do not set the main model to @kimi-k3.1-pro.')]), []);
eq('A21 Chinese negation before the role suppresses an assignment',
  parseDirectives([userText('不要把主模型设置为@kimi-k3.1-pro')]), []);

// ===========================================================================
console.log('\n--- B. directive state schema and patch folding ---');
// ===========================================================================

const validState = { pins: { main: { reference: 'x' } }, topLevel: true, inherited: 0 };
eq('B1  a valid state is canonicalized without changing its contents',
  normalizeDirectiveState(validState), validState);
eq('B2  omitted provenance takes canonical topLevel/inherited defaults',
  normalizeDirectiveState({ pins: {} }), { pins: {}, topLevel: true, inherited: 0 });
eq('B3  known pins and provenance survive while unknown fields are stripped',
  normalizeDirectiveState({
    pins: {
      main: { reference: 'x', extra: 'drop' },
      unknown: { reference: 'also-drop' },
    },
    topLevel: false,
    inherited: 3,
    junk: true,
  }),
  { pins: { main: { reference: 'x' } }, topLevel: false, inherited: 3 });
eq('B4  invalid inherited counts canonicalize to zero',
  normalizeDirectiveState({ pins: {}, topLevel: false, inherited: -1 }),
  { pins: {}, topLevel: false, inherited: 0 });

const replacementPatches = parseDirectives([
  userText('Use @first-main as the main model.'),
  userText('Use @last-main as the main model.'),
]);
eq('B5  repeated same-role assignments remain in prose order',
  replacementPatches,
  [{ role: 'main', reference: 'first-main' }, { role: 'main', reference: 'last-main' }]);

const foldBase = normalizeDirectiveState({
  pins: { main: { reference: 'old-main' }, vision: { reference: 'keep-vision' } },
  topLevel: false,
  inherited: 2,
});
const folded = applyDirectivePatches(foldBase, replacementPatches);
eq('B6  the later same-role assignment wins when patches are folded',
  folded,
  {
    pins: { main: { reference: 'last-main' }, vision: { reference: 'keep-vision' } },
    topLevel: false,
    inherited: 2,
  });
eq('B7  patch folding does not mutate the input state',
  foldBase,
  {
    pins: { main: { reference: 'old-main' }, vision: { reference: 'keep-vision' } },
    topLevel: false,
    inherited: 2,
  });

eq('B8  an explicit per-role clear removes only that role',
  applyDirectivePatches(folded, [{ role: 'main', clear: true }]),
  { pins: { vision: { reference: 'keep-vision' } }, topLevel: false, inherited: 2 });

const allPins = normalizeDirectiveState({
  pins: {
    main: { reference: 'main-model' },
    planning: { reference: 'planning-model' },
    execution: { reference: 'execution-model' },
    vision: { reference: 'vision-model' },
  },
  topLevel: true,
  inherited: 0,
});
eq('B9  an all-role clear removes every pin',
  applyDirectivePatches(allPins, parseDirectives([userText('所有模型恢复自动路由')])),
  { pins: {}, topLevel: true, inherited: 0 });

check('B10 malformed patches are ignored without changing state identity',
  applyDirectivePatches(allPins, [
    { role: 'unknown', reference: 'x' },
    { role: 'main', reference: 'not a model' },
    null,
  ]) === allPins);

check('B11 state schema rejects null', throws(() => normalizeDirectiveState(null)));
check('B12 state schema rejects a missing pins object', throws(() => normalizeDirectiveState({})));
check('B13 state schema rejects null pins', throws(() => normalizeDirectiveState({ pins: null })));
check('B14 state schema rejects a malformed model reference',
  throws(() => normalizeDirectiveState({ pins: { main: { reference: 'not a model' } } })));
check('B15 state schema rejects a non-string model reference',
  throws(() => normalizeDirectiveState({ pins: { main: { reference: 7 } } })));
check('B16 state schema rejects a null role pin',
  throws(() => normalizeDirectiveState({ pins: { main: null } })));

// ===========================================================================
console.log('\n--- C. directiveReferenceParts ---');
// ===========================================================================

eq('C1  a bare model id has no provider component',
  directiveReferenceParts('kimi-k3.1-pro'), { model: 'kimi-k3.1-pro' });
eq('C2  the first slash separates provider from model',
  directiveReferenceParts('pku-corpus/kimi-k3.1-pro'),
  { provider: 'pku-corpus', model: 'kimi-k3.1-pro' });
eq('C3  later slashes remain in the model suffix',
  directiveReferenceParts('openrouter/openai/gpt-5.1'),
  { provider: 'openrouter', model: 'openai/gpt-5.1' });

// ===========================================================================
console.log('\n--- D. resolveModelDirective ---');
// ===========================================================================

{
  const route = { provider: 'pku-corpus', model: 'kimi-k3.1-pro' };
  eq('D1  a unique bare id resolves against a complete catalog',
    resolveModelDirective({ reference: route.model }, snapshot([route], true)),
    { status: 'ok', reference: route.model, route });
}

{
  const first = { provider: 'provider-a', model: 'shared-model' };
  const second = { provider: 'provider-b', model: 'shared-model' };
  eq('D2  duplicate providers are ambiguous and never select the first route',
    resolveModelDirective({ reference: 'shared-model' }, snapshot([first, second], true, [first])),
    { status: 'ambiguous', reference: 'shared-model', matches: [first, second] });
}

{
  const route = { provider: 'pku-corpus', model: 'known-model' };
  eq('D3  an unknown bare id is unknown once the catalog is complete',
    resolveModelDirective({ reference: 'missing-model' }, snapshot([route], true)),
    { status: 'unknown', reference: 'missing-model', matches: [] });
  eq('D4  an absent id is unresolved while the catalog is incomplete',
    resolveModelDirective({ reference: 'missing-model' }, snapshot([route], false)),
    { status: 'unresolved', reference: 'missing-model', matches: [] });
  eq('D5  a catalog-only unique match stays unresolved while discovery is incomplete',
    resolveModelDirective({ reference: route.model }, snapshot([route], false)),
    { status: 'unresolved', reference: route.model, matches: [route] });
  eq('D6  a unique configured route resolves even while discovery is incomplete',
    resolveModelDirective({ reference: route.model }, snapshot([route], false, [route])),
    { status: 'ok', reference: route.model, route });
}

eq('D7  a qualified exact route resolves while the catalog is cold',
  resolveModelDirective(
    { reference: 'pku-corpus/kimi-k3.1-pro' },
    snapshot([], false, [], ['pku-corpus']),
  ),
  {
    status: 'ok',
    reference: 'pku-corpus/kimi-k3.1-pro',
    route: { provider: 'pku-corpus', model: 'kimi-k3.1-pro' },
  });

eq('D8  an unregistered qualified provider is rejected',
  resolveModelDirective(
    { reference: 'ghost/kimi-k3.1-pro' },
    snapshot([], false, [], ['pku-corpus']),
  ),
  { status: 'unknown-provider', reference: 'ghost/kimi-k3.1-pro' });

{
  const route = { provider: 'pku-corpus', model: 'kimi-k3.1-pro' };
  eq('D9  bare model-id matching is case sensitive',
    resolveModelDirective({ reference: 'Kimi-k3.1-pro' }, snapshot([route], true)),
    { status: 'unknown', reference: 'Kimi-k3.1-pro', matches: [] });
  eq('D10 qualified provider matching is case sensitive',
    resolveModelDirective({ reference: 'PKU-CORPUS/kimi-k3.1-pro' }, snapshot([route], true)),
    { status: 'unknown-provider', reference: 'PKU-CORPUS/kimi-k3.1-pro' });
}

{
  const route = { provider: 'pku-corpus', model: 'kimi-k3.1-pro', reasoningEffort: 'high' };
  eq('D11 a matching configured bare route preserves reasoningEffort',
    resolveModelDirective({ reference: route.model }, snapshot([route], false, [route])),
    { status: 'ok', reference: route.model, route });
  eq('D12 a matching configured qualified route preserves reasoningEffort',
    resolveModelDirective({ reference: `${route.provider}/${route.model}` }, snapshot([route], false, [route])),
    { status: 'ok', reference: `${route.provider}/${route.model}`, route });
}

console.log(`\nTALLY: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
