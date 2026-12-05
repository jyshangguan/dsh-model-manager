/**
 * Model check suite for @darkbear9494/dsh-model-manager (0.8.0).
 *
 * Covers the host half of the "Model check" feature: the one shared check
 * function behind the `model_manager` tool's action "check" and the optional
 * POST `/model-manager/api/check` route.
 *
 * Contract under test:
 *   - the response carries `declared` (a CONFIG statement: declared / unknown /
 *     unresolved / unregistered) and the deprecated flat `modalities` alias —
 *     and NO `verdict` field anywhere;
 *   - `probes` is present only when requested, and every probe result is
 *     `{ status: 'ok' | 'error' | 'skipped' }` with latency only on ok, detail
 *     on error/skipped, and a client-switched `reason` only on skipped;
 *   - the text probe prepares `maxTokens: 1` and streams EXACTLY
 *     `{ ...call.config, messages, purpose, signal }` — the B1 guard: nothing
 *     (maxTokens included) may be re-set outside `call.config`, because the
 *     dsh-llm service throws INVALID_PREPARED_CALL on any mismatch;
 *   - the image probe gates on the declared config BEFORE it stores anything,
 *     then stores one 83-byte 16×16 PNG (sides above 10px: the qwen-omni
 *     family on OpenAI-compatible gateways rejects smaller images) as a
 *     Buffer and streams it as `{ type: 'image', attachment: ref }`;
 *   - every HTTP status the route can answer (405/400/413/503/500) and the
 *     optional arming of the route: a headless composition (no `webServer`)
 *     must still apply, and a late `internal/service` event must arm it exactly
 *     once.
 *
 * The context mock mirrors test/delegation.test.mjs: a services map behind
 * `ctx.get`, `ctx.inject(deps, cb)` exposing services as scope properties,
 * `ctx.on` recording handlers, `ctx.effect(fn)` invoking immediately, and a
 * logger recording into an array.
 *
 * Run: node test/check.test.mjs
 */
import { PLUGIN } from './paths.mjs';

const plugin = await import(PLUGIN);

const CONFIG = {
  roles: {
    main: { models: [] },
    planning: { models: [] },
    execution: { models: [] },
    vision: { models: [] },
  },
  strategy: { mode: 'managed' },
  // No scheduled update checks in a unit test: the timers are unref'd anyway,
  // but switching them off keeps the run hermetic and quiet.
  update: { enabled: false },
};

const PROVIDER = 'pku-corpus';
const MODEL = 'm1';

/** A 1×1 RGBA PNG: its presence in the streamed message is the point. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let passed = 0;
let failed = 0;

const check = (label, got, want) => {
  const ok = got === want;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) {
    console.log(`        got  ${JSON.stringify(got)}`);
    console.log(`        want ${JSON.stringify(want)}`);
    failed += 1;
  } else passed += 1;
};

const checkTrue = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) {
    console.log(`        ${detail ?? 'condition false'}`);
    failed += 1;
  } else passed += 1;
};

const has = (object, key) => object !== undefined && object !== null && key in object;

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/**
 * A fake `llm` service.
 *
 * `listProviders` is SYNCHRONOUS (the real one is), `listModels` is async and
 * can throw (an adapter whose catalog failed), `resolveModelInfo` returns a
 * configurable info object or throws an LlmError-shaped `{ code, message }`,
 * and `prepareCall` hands back a call whose `stream(opts)` is an async
 * generator recording the exact options it was driven with.
 *
 * CRITICAL: the returned `call.config` ECHOES `maxTokens` back from the
 * prepared config. The previous fake dropped it, which is exactly why the
 * "stream options re-set maxTokens" bug survived: a fake that forgets the field
 * cannot notice that the real adapter would reject the mismatch.
 * `preparedMaxTokens` overrides the echoed value to model an adapter that
 * clamps the request (the stream options must follow `call.config`, never the
 * requested value).
 */
function makeLlm({
  providers = [{ id: PROVIDER, name: 'PKU' }],
  models = [{ provider: PROVIDER, id: MODEL, name: 'M1' }],
  modelsError,
  info = { inputModalities: ['text', 'image'] },
  infoError,
  stream = 'yield',
  streamError = { code: 'AUTH', message: 'bad credential' },
  preparedMaxTokens,
  // The usage counts the healthy fake reports: text-only baseline vs a
  // request that carries the probe image. Defaults make the image count MORE
  // (a real image-capable route); equal or lower values model a gateway that
  // accepts the request but silently drops the image (the live glm-5).
  textInputTokens = 5,
  imageInputTokens = 32,
  withoutPrepareCall = false,
} = {}) {
  const calls = {
    listProviders: 0,
    listModels: [],
    resolve: [],
    prepareCall: [],
    prepared: [],
    streams: [],
    streamCompleted: [],
    abortObserved: [],
  };
  const llm = {
    listProviders: () => {
      calls.listProviders += 1;
      return providers;
    },
    listModels: async (provider) => {
      calls.listModels.push(provider);
      if (modelsError !== undefined) throw modelsError;
      // The real service refuses a provider it does not know, which is why an
      // unregistered route is also unadvertised.
      if (!providers.some((entry) => entry.id === provider)) {
        throw { code: 'NO_ADAPTER', message: `unknown provider ${provider}` };
      }
      return models;
    },
    resolveModelInfo: async (provider, model, signal) => {
      calls.resolve.push({ provider, model, signal });
      if (infoError !== undefined) throw infoError;
      return info;
    },
  };
  if (!withoutPrepareCall) {
    llm.prepareCall = async (config, signal) => {
      calls.prepareCall.push({ config, signal });
      // A route whose adapter cannot RESOLVE cannot prepare a call either: the
      // real service throws the same LlmError the resolve threw.
      if (infoError !== undefined) throw infoError;
      const prepared = {
        provider: config.provider,
        model: config.model,
        ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
      };
      if (preparedMaxTokens !== undefined) prepared.maxTokens = preparedMaxTokens;
      calls.prepared.push(prepared);
      return {
        // The real `call.config` is the prepared route; spreading it into the
        // stream options is what an adapter demands.
        config: prepared,
        stream: (options) => {
          calls.streams.push(options);
          return (async function* () {
            try {
              if (stream === 'throw') throw streamError;
              if (stream === 'empty') return;
              if (stream === 'refuse') {
                // The pi-ai error event: a usage chunk FIRST, then an error
                // finish. The old probe aborted on the usage chunk and called
                // this a success — the exact live bug ("every model takes
                // images").
                yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
                yield {
                  type: 'finish',
                  reason: { kind: 'error', failure: streamError },
                };
                return;
              }
              if (stream === 'hang') {
                // A route that never answers: only the probe's timeout abort
                // can end this.
                await new Promise((resolve, reject) => {
                  options.signal?.addEventListener('abort', () => {
                    const error = new Error('The operation was aborted');
                    error.name = 'AbortError';
                    reject(error);
                  });
                });
                return;
              }
              if (stream === 'noUsage') {
                // A protocol/adapter that never reports a usage chunk: the
                // drop detection must degrade, not guess.
                yield { type: 'block-start', index: 0, blockType: 'text' };
                yield { type: 'text-delta', index: 0, text: 'o' };
                calls.streamCompleted.push(true);
                yield { type: 'finish', reason: { kind: 'max-tokens' } };
                return;
              }
              // The healthy path: content chunks, a usage chunk, then the
              // terminal finish (pi-ai order). Completion is recorded BEFORE
              // the finish yield: the consumer breaks at that chunk, which
              // unwinds the generator through `finally` and never resumes the
              // code after the yield. The usage chunk's inputTokens mirrors
              // the request content — an image request counts the image
              // (imageInputTokens, above the text baseline by default), a
              // text-only request does not — because the silent-drop
              // detection compares exactly those two counts.
              const content = options.messages?.[0]?.content;
              const hasImage = Array.isArray(content)
                && content.some((block) => block?.type === 'image');
              const inputTokens = hasImage ? imageInputTokens : textInputTokens;
              yield { type: 'block-start', index: 0, blockType: 'text' };
              yield { type: 'text-delta', index: 0, text: 'o' };
              yield { type: 'usage', usage: { inputTokens, outputTokens: 1, totalTokens: inputTokens + 1 } };
              calls.streamCompleted.push(true);
              yield { type: 'finish', reason: { kind: 'max-tokens' } };
            } finally {
              // Unwinding happens on `break` at the finish; a successful probe
              // reads to the terminal chunk and no longer aborts early.
              calls.abortObserved.push(options.signal?.aborted === true);
            }
          })();
        },
      };
    };
  }
  return { llm, calls };
}

/** A fake `webServer`: records registrations, throws on a duplicate route. */
function makeWebServer() {
  const registered = [];
  let detaches = 0;
  return {
    registered,
    get detaches() {
      return detaches;
    },
    register(entry) {
      if (registered.some((seen) => seen.kind === entry.kind && seen.path === entry.path)) {
        throw new Error(`route already registered: ${entry.path}`);
      }
      registered.push(entry);
      return () => {
        detaches += 1;
      };
    },
  };
}

/** A fake durable attachment store: records what the image probe stored. */
function makeAttachments({ fail, refs } = {}) {
  const calls = { saveImages: [] };
  const stored = refs ?? [{ attachmentId: 'blob-1', name: 'model-manager-probe.png', mediaType: 'image/png' }];
  return {
    calls,
    refs: stored,
    saveImages: async (entries) => {
      calls.saveImages.push(entries);
      if (fail !== undefined) throw fail;
      return stored;
    },
  };
}

/**
 * Apply the plugin against a mock context.
 *
 * Returns the context, the recorded event handlers, the registered tools and
 * the services map — the last one so a test can add a service LATER (the
 * `internal/service` race the route arming exists for).
 */
function makeHarness({
  llm,
  includeLlm = true,
  webServer,
  includeWebServer = true,
  attachments,
  settings,
  credentials,
} = {}) {
  const handlers = new Map();
  const tools = [];
  const sections = [];
  const logs = [];
  const services = {
    tools: {
      register: (tool) => {
        tools.push(tool);
        return () => {};
      },
      get: () => undefined,
    },
    systemPrompt: {
      section: (section) => {
        sections.push(section);
        return () => {};
      },
    },
  };
  if (includeLlm && llm !== undefined) services.llm = llm;
  if (includeWebServer && webServer !== undefined) services.webServer = webServer;
  if (attachments !== undefined) services.attachments = attachments;
  if (settings !== undefined) services.settings = settings;
  if (credentials !== undefined) services.credentials = credentials;

  const ctx = {
    logger: () => ({
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    }),
    get: (name) => services[name],
    on: (event, handler) => {
      handlers.set(event, handler);
    },
    inject: (deps, callback) => {
      const scoped = Object.create(ctx);
      for (const dep of deps) scoped[dep] = services[dep];
      callback(scoped);
    },
    effect: (fn) => fn(),
  };

  plugin.apply(ctx, CONFIG);
  return { ctx, handlers, tools, sections, logs, services };
}

/** A node:http-style request whose body is one async-iterable chunk. */
function makeRequest(method, body) {
  return {
    method,
    [Symbol.asyncIterator]: async function* () {
      if (typeof body === 'string') yield Buffer.from(body);
    },
  };
}

/** A node:http-style response recording the status, headers and body. */
function makeResponse() {
  const res = { status: undefined, headers: undefined, body: undefined };
  res.writeHead = (status, headers) => {
    res.status = status;
    res.headers = headers;
  };
  res.end = (payload) => {
    res.body = payload;
  };
  return res;
}

/**
 * Wait for the route's floating `void handleCheckRequest(...)` promise to
 * settle: the handler is deliberately not awaited by the wiring.
 */
async function settle(res) {
  for (let attempt = 0; attempt < 250 && res.body === undefined; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return res;
}

/** Drive the registered route once and decode its JSON answer. */
async function callRoute(harness, method, body) {
  const entry = harness.services.webServer.registered[0];
  const res = makeResponse();
  entry.handler(makeRequest(method, body), res);
  await settle(res);
  return {
    status: res.status,
    headers: res.headers,
    raw: res.body,
    body: res.body === undefined ? undefined : JSON.parse(res.body),
  };
}

const checkPayload = async (harness, payload) =>
  callRoute(harness, 'POST', JSON.stringify({ provider: PROVIDER, model: MODEL, ...payload }));

const declaredOf = (answer) => answer.body?.declared;

// ---------------------------------------------------------------------------
// The route contract constants
// ---------------------------------------------------------------------------

console.log('--- route contract ---');
check('C1 CHECK_ROUTE_PATH is the exact literal both halves agree on',
  plugin.CHECK_ROUTE_PATH, '/model-manager/api/check');
const PROBE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR4nGNoWHDiPyWYYdSAUQNGDRguBgAAweznH3m6Sr8AAAAASUVORK5CYII=';
check('C2 the probe PNG decodes to 83 bytes',
  Buffer.from(PROBE_PNG_B64, 'base64').length, 83);
check('C3 the probe PNG starts with the PNG signature',
  JSON.stringify(Buffer.from(PROBE_PNG_B64, 'base64').subarray(0, 8)),
  JSON.stringify(PNG_SIGNATURE));
check('C3a the probe PNG is 16×16 (sides above the 10px qwen-omni floor)',
  (() => {
    const bytes = Buffer.from(PROBE_PNG_B64, 'base64');
    return `${bytes.readUInt32BE(16)}×${bytes.readUInt32BE(20)}`;
  })(), '16×16');

// ---------------------------------------------------------------------------
// declared: the four statuses
// ---------------------------------------------------------------------------

console.log('\n--- declared: declared (image) ---');
{
  const { llm, calls } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const webServer = makeWebServer();
  const harness = makeHarness({ llm, webServer });
  const answer = await checkPayload(harness, {});
  check('C4 a registered, advertised image model declares text+image',
    declaredOf(answer)?.status, 'declared');
  check('C5 declared.modalities carries the resolved list',
    JSON.stringify(declaredOf(answer)?.modalities), JSON.stringify(['text', 'image']));
  check('C6 declared carries exactly status and modalities',
    JSON.stringify(Object.keys(declaredOf(answer) ?? {}).sort()),
    JSON.stringify(['modalities', 'status']));
  check('C7 registered and advertised are both true',
    `${answer.body?.registered}/${answer.body?.advertised}`, 'true/true');
  check('C8 the route answers HTTP 200', answer.status, 200);
  check('C9 the response is JSON',
    answer.headers?.['content-type'], 'application/json; charset=utf-8');
  check('C10 the deprecated flat alias equals declared.modalities',
    JSON.stringify(answer.body?.modalities), JSON.stringify(declaredOf(answer)?.modalities));
  check('C11 the response carries NO verdict field', has(answer.body, 'verdict'), false);
  check('C12 the response carries NO live field', has(answer.body, 'live'), false);
  check('C13 no probes block when probes were not requested',
    has(answer.body, 'probes'), false);
  check('C14 no generation is attempted without a probe', calls.prepareCall.length, 0);
  check('C15 the route is registered at CHECK_ROUTE_PATH',
    webServer.registered[0]?.path, plugin.CHECK_ROUTE_PATH);
  check('C16 the route registration kind is exact', webServer.registered[0]?.kind, 'exact');
}

console.log('\n--- declared: text-only ---');
{
  const { llm } = makeLlm({ info: { inputModalities: ['text'] } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C17 a text-only model is still declared', declaredOf(answer)?.status, 'declared');
  check('C18 a text-only model reports exactly [text]',
    JSON.stringify(declaredOf(answer)?.modalities), JSON.stringify(['text']));
  check('C19 the alias is the same list',
    JSON.stringify(answer.body?.modalities), JSON.stringify(['text']));
}

console.log('\n--- declared: canonical order / filtering ---');
{
  const { llm } = makeLlm({ info: { inputModalities: ['image', 'text'] } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C20 modalities are normalised to text-first canonical order',
    JSON.stringify(declaredOf(answer)?.modalities), JSON.stringify(['text', 'image']));
}
{
  const { llm } = makeLlm({ info: { inputModalities: ['audio', 'image', 'text', 'video'] } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C21 modalities are filtered to text and image',
    JSON.stringify(declaredOf(answer)?.modalities), JSON.stringify(['text', 'image']));
}

console.log('\n--- declared: unknown ---');
{
  const { llm } = makeLlm({ info: {} });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C22 an ABSENT inputModalities key is unknown, not text-only',
    declaredOf(answer)?.status, 'unknown');
  check('C23 unknown modalities are null', declaredOf(answer)?.modalities, null);
  check('C24 the alias is null for unknown', answer.body?.modalities, null);
}
{
  // An adapter that resolves to no info at all says nothing about modalities.
  const { llm } = makeLlm({ info: null });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C25 an undefined resolve result is unknown', declaredOf(answer)?.status, 'unknown');
}
{
  // `inputModalities` that is not an array is not a declaration either.
  const { llm } = makeLlm({ info: { inputModalities: 'text' } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C26 a non-array inputModalities is unknown', declaredOf(answer)?.status, 'unknown');
  check('C27 a non-array declaration leaves modalities null',
    declaredOf(answer)?.modalities, null);
}

console.log('\n--- declared: unresolved ---');
{
  const { llm } = makeLlm({ infoError: { code: 'NO_ADAPTER', message: 'no adapter for m1' } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C28 a throwing resolve is unresolved', declaredOf(answer)?.status, 'unresolved');
  check('C29 the unresolved detail carries the LlmError code',
    declaredOf(answer)?.detail, 'NO_ADAPTER');
  check('C30 an unresolved route has no modalities', declaredOf(answer)?.modalities, null);
  check('C31 the alias is null for unresolved', answer.body?.modalities, null);
  check('C32 the top-level detail field is gone (it lives inside declared)',
    has(answer.body, 'detail'), false);
}
{
  const { llm } = makeLlm({ infoError: new Error('adapter blew up') });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C33 a codeless error falls back to its message in declared.detail',
    declaredOf(answer)?.detail, 'adapter blew up');
}

console.log('\n--- declared: unregistered ---');
{
  const { llm, calls } = makeLlm({
    providers: [{ id: 'someone-else', name: 'Other' }],
    infoError: { code: 'NO_ADAPTER', message: 'no adapter for this route' },
  });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C34 an unknown provider is unregistered', declaredOf(answer)?.status, 'unregistered');
  check('C35 an unregistered route is never advertised', answer.body?.advertised, false);
  check('C36 an unregistered route has no modalities', declaredOf(answer)?.modalities, null);
  check('C37 the alias is null for unregistered', answer.body?.modalities, null);
  check('C38 an unregistered route carries no declared.detail',
    has(declaredOf(answer), 'detail'), false);
  check('C39 resolveModelInfo is not even asked for an unregistered route',
    calls.resolve.length, 0);
}

// ---------------------------------------------------------------------------
// advertised is independent of resolution
// ---------------------------------------------------------------------------

console.log('\n--- advertised is independent of resolution ---');
{
  const { llm } = makeLlm({ modelsError: new Error('catalog request failed') });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C40 a throwing listModels reports advertised false', answer.body?.advertised, false);
  check('C41 a failed catalog does not stop the declaration check',
    declaredOf(answer)?.status, 'declared');
}
{
  const { llm } = makeLlm({ models: [{ provider: PROVIDER, id: 'm2', name: 'M2' }] });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, {});
  check('C42 a model missing from the catalog is advertised false', answer.body?.advertised, false);
  check('C43 registered stays true for a registered provider', answer.body?.registered, true);
}

// ---------------------------------------------------------------------------
// Text probe
// ---------------------------------------------------------------------------

console.log('\n--- text probe: ok ---');
{
  const { llm, calls } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { probes: { text: true } });
  check('C44 a route that yields one chunk probes ok', answer.body?.probes?.text?.status, 'ok');
  checkTrue('C45 a successful probe reports a latency',
    typeof answer.body?.probes?.text?.latencyMs === 'number',
    `latencyMs: ${JSON.stringify(answer.body?.probes?.text?.latencyMs)}`);
  check('C46 exactly one prepareCall was made', calls.prepareCall.length, 1);
  check('C47 exactly one stream was opened', calls.streams.length, 1);
  check('C48 prepareCall received maxTokens: 1',
    calls.prepareCall[0]?.config?.maxTokens, 1);
  check('C49 prepareCall received the route',
    `${calls.prepareCall[0]?.config?.provider}/${calls.prepareCall[0]?.config?.model}`,
    `${PROVIDER}/${MODEL}`);
  const options = calls.streams[0] ?? {};
  check('C50 the stream options take maxTokens === call.config.maxTokens (B1 guard)',
    options.maxTokens, calls.prepared[0]?.maxTokens);
  check('C51 the proven maxTokens was the prepared one', calls.prepared[0]?.maxTokens, 1);
  check('C52 the stream options carry the prepared provider/model',
    `${options.provider}/${options.model}`, `${PROVIDER}/${MODEL}`);
  check('C53 the probe is labelled for the check feature',
    options.purpose, 'model-manager:check');
  check('C54 the probe is a one-message text prompt',
    options.messages?.[0]?.content?.[0]?.text, 'ping');
  check('C55 the probe carries an abort signal', typeof options.signal?.aborted, 'boolean');
  check('C56 the probe is NOT session-owned (no sessionId)', 'sessionId' in options, false);
  check('C57 the probe reads the stream to its terminal finish, no early abort',
    calls.streamCompleted.includes(true) && !calls.abortObserved.includes(true), true,
    `completed=${JSON.stringify(calls.streamCompleted)} aborted=${JSON.stringify(calls.abortObserved)}`);
  check('C58 the response has no probes.image key when only text was requested',
    has(answer.body?.probes, 'image'), false);
  check('C59 a probe result carries no reason on success',
    has(answer.body?.probes?.text, 'reason'), false);
  check('C60 a probe result carries no detail on success',
    has(answer.body?.probes?.text, 'detail'), false);
}

console.log('\n--- text probe: the B1 clamp regression ---');
{
  // An adapter may clamp the prepared maxTokens; the stream options must then
  // carry the CLAMPED value, proving nothing is re-set outside call.config.
  const { llm, calls } = makeLlm({ preparedMaxTokens: 2 });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { probes: { text: true } });
  check('C61 the probe still asks for maxTokens: 1 at prepare time',
    calls.prepareCall[0]?.config?.maxTokens, 1);
  check('C62 a clamped call.config wins: stream maxTokens === call.config.maxTokens',
    calls.streams[0]?.maxTokens, 2);
  check('C63 the clamped probe still answers', answer.body?.probes?.text?.status, 'ok');
}

console.log('\n--- text probe: failures are data, not a 500 ---');
{
  const { llm } = makeLlm({ stream: 'throw', streamError: { code: 'AUTH', message: 'bad key' } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { probes: { text: true } });
  check('C64 a throwing stream is HTTP 200 with data', answer.status, 200);
  check('C65 a throwing stream reports an error probe', answer.body?.probes?.text?.status, 'error');
  check('C66 the probe detail carries the LlmError code',
    answer.body?.probes?.text?.detail, 'AUTH');
  check('C67 a failed probe does not invent a verdict', has(answer.body, 'verdict'), false);
}
{
  const { llm } = makeLlm({ stream: 'empty' });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { probes: { text: true } });
  check('C68 a stream that yields nothing is not a success',
    answer.body?.probes?.text?.status, 'error');
  check('C69 an empty stream is classified', answer.body?.probes?.text?.detail, 'empty stream');
}

console.log('\n--- text probe: a provider refusal arrives as a finish chunk ---');
{
  // THE live 0.8.1 bug: an OpenAI-compatible gateway answers a text-only
  // model's image request with HTTP 400, pi-ai converts that into a `usage`
  // chunk plus an error finish chunk, and the old probe aborted on the first
  // chunk — reporting the refusal as a success ("every model takes images").
  const { llm } = makeLlm({
    stream: 'refuse',
    streamError: {
      code: 'INVALID_PARAMETER',
      message: 'The current model only supports text modality and does not support image input.',
    },
  });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { probes: { text: true } });
  check('C69a a refusal finish is an ERROR, not a success',
    answer.body?.probes?.text?.status, 'error');
  check('C69b the refusal detail carries the failure code',
    String(answer.body?.probes?.text?.detail ?? '').startsWith('INVALID_PARAMETER'), true);
  check('C69c the refusal detail carries the gateway message',
    String(answer.body?.probes?.text?.detail ?? '').includes('only supports text modality'), true);
  check('C69d the refusal is still HTTP 200 data', answer.status, 200);
}

console.log('\n--- text probe: a route that never answers times out ---');
{
  // The timeout path with a stream that only the probe's abort can end.
  globalThis.__DSH_MODEL_MANAGER_PROBE_TIMEOUT_MS__ = 40;
  try {
    const { llm } = makeLlm({ stream: 'hang' });
    const harness = makeHarness({ llm, webServer: makeWebServer() });
    const answer = await checkPayload(harness, { probes: { text: true } });
    check('C69e a hanging stream is a timeout, not a success',
      answer.body?.probes?.text?.status === 'error'
        && answer.body?.probes?.text?.detail === 'timeout', true);
  } finally {
    delete globalThis.__DSH_MODEL_MANAGER_PROBE_TIMEOUT_MS__;
  }
}

console.log('\n--- text probe: route state gates it ---');
{
  const { llm, calls } = makeLlm({ providers: [{ id: 'someone-else', name: 'Other' }] });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { probes: { text: true } });
  check('C70 an unregistered route skips the text probe',
    answer.body?.probes?.text?.status, 'skipped');
  check('C71 nothing was generated for an unregistered route', calls.prepareCall.length, 0);
  check('C72 the unregistered skip carries a human detail',
    answer.body?.probes?.text?.detail, 'provider is not registered');
  check('C73 the client-switched reason vocabulary is not invented for text',
    has(answer.body?.probes?.text, 'reason'), false);
}
{
  // An unresolved route still gets the real generation attempt: the adapter's
  // own code is more informative than a manufactured skip.
  const { llm, calls } = makeLlm({ infoError: { code: 'NO_ADAPTER' } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { probes: { text: true } });
  check('C74 an unresolved route still runs the text probe', calls.prepareCall.length, 1);
  check('C75 the unresolved text probe reports the real error',
    answer.body?.probes?.text?.status, 'error');
  check('C76 the unresolved text probe carries the real code',
    answer.body?.probes?.text?.detail, 'NO_ADAPTER');
}

// ---------------------------------------------------------------------------
// Image probe
// ---------------------------------------------------------------------------

console.log('\n--- image probe: config gate ---');
{
  const { llm, calls } = makeLlm({ info: { inputModalities: ['text'] } });
  const attachments = makeAttachments();
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
  const answer = await checkPayload(harness, { probes: { image: true } });
  check('C77 a text-only config skips the image probe',
    answer.body?.probes?.image?.status, 'skipped');
  check('C78 the skip reason is image-not-enabled',
    answer.body?.probes?.image?.reason, 'image-not-enabled');
  checkTrue('C79 the skip explains the gate in a sentence',
    typeof answer.body?.probes?.image?.detail === 'string'
      && answer.body.probes.image.detail.length > 0,
    JSON.stringify(answer.body?.probes?.image?.detail));
  check('C80 a text-only config stores NOTHING', attachments.calls.saveImages.length, 0);
  check('C81 a text-only config generates only the text baseline',
    calls.prepareCall.length, 1);
  check('C82 the skip carries no latency', has(answer.body?.probes?.image, 'latencyMs'), false);
}
{
  const { llm } = makeLlm({ info: {} });
  const attachments = makeAttachments();
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
  const answer = await checkPayload(harness, { probes: { image: true } });
  check('C83 unknown declared config skips the image probe too',
    answer.body?.probes?.image?.reason, 'image-not-enabled');
  check('C84 unknown declared config stores nothing', attachments.calls.saveImages.length, 0);
}
{
  const { llm } = makeLlm({ infoError: { code: 'NO_ADAPTER' } });
  const attachments = makeAttachments();
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
  const answer = await checkPayload(harness, { probes: { image: true } });
  check('C85 an unresolved route skips the image probe',
    answer.body?.probes?.image?.status, 'skipped');
  check('C86 the unresolved reason is route-unresolved',
    answer.body?.probes?.image?.reason, 'route-unresolved');
  check('C87 the unresolved reason names the code',
    answer.body?.probes?.image?.detail, 'NO_ADAPTER');
  check('C88 an unresolved route stores nothing', attachments.calls.saveImages.length, 0);
}
{
  const { llm } = makeLlm({ providers: [{ id: 'someone-else', name: 'Other' }] });
  const attachments = makeAttachments();
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
  const answer = await checkPayload(harness, { probes: { image: true } });
  check('C89 an unregistered route skips the image probe',
    answer.body?.probes?.image?.reason, 'image-not-enabled');
  check('C90 an unregistered route stores nothing', attachments.calls.saveImages.length, 0);
}

console.log('\n--- image probe: no attachment store ---');
{
  const { llm, calls } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { probes: { image: true } });
  check('C91 a composition without an attachment store skips',
    answer.body?.probes?.image?.status, 'skipped');
  check('C92 the reason is no-attachments',
    answer.body?.probes?.image?.reason, 'no-attachments');
  checkTrue('C93 the no-attachments skip explains itself',
    typeof answer.body?.probes?.image?.detail === 'string'
      && answer.body.probes.image.detail.includes('attachment store'),
    JSON.stringify(answer.body?.probes?.image?.detail));
  check('C94 only the text baseline ran', calls.prepareCall.length, 1);
}
{
  // Present but unusable: a service object without saveImages is the same as
  // no service at all.
  const { llm } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments: { get: () => undefined } });
  const answer = await checkPayload(harness, { probes: { image: true } });
  check('C95 a store without saveImages reports no-attachments',
    answer.body?.probes?.image?.reason, 'no-attachments');
}

console.log('\n--- image probe: the real path ---');
{
  const { llm, calls } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const attachments = makeAttachments();
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
  const answer = await checkPayload(harness, { probes: { image: true } });
  check('C96 an image-capable route probes ok', answer.body?.probes?.image?.status, 'ok');
  check('C96a an image-only request still reports the text baseline it ran',
    answer.body?.probes?.text?.status, 'ok');
  check('C97 exactly one saveImages call was made', attachments.calls.saveImages.length, 1);
  const stored = attachments.calls.saveImages[0];
  check('C98 the store received EXACTLY one entry',
    Array.isArray(stored) ? stored.length : -1, 1);
  const entry = stored?.[0] ?? {};
  check('C99 the entry is an image', entry.type, 'image');
  check('C100 the entry is declared image/png', entry.mediaType, 'image/png');
  checkTrue('C101 the entry data is a Buffer', Buffer.isBuffer(entry.data),
    String(entry.data?.constructor?.name));
  check('C102 the entry data is the 83-byte probe PNG',
    Buffer.isBuffer(entry.data) ? entry.data.length : -1, 83);
  checkTrue('C103 the entry data starts with the PNG signature',
    Buffer.isBuffer(entry.data)
      && entry.data.subarray(0, 8).equals(PNG_SIGNATURE),
    JSON.stringify(entry.data?.subarray?.(0, 8)));
  checkTrue('C104 the entry data is NOT the base64 string',
    typeof entry.data !== 'string', typeof entry.data);
  check('C105 the entry is named for the probe', entry.name, 'model-manager-probe.png');
  check('C106 the image probe runs the text baseline plus the image generation',
    calls.prepareCall.length, 2);
  check('C107 the generation prepares maxTokens: 1',
    calls.prepareCall[0]?.config?.maxTokens, 1);
  // The FIRST stream is the text baseline; the image message is the second.
  const content = calls.streams[1]?.messages?.[0]?.content ?? [];
  check('C108 the streamed message has two blocks', content.length, 2);
  check('C109 the first block is the text prompt', content[0]?.text, 'ping');
  check('C110 the second block is an image attachment block',
    `${content[1]?.type}`, 'image');
  checkTrue('C111 the image block carries the stored attachment ref by identity',
    content[1]?.attachment === attachments.refs[0],
    JSON.stringify(content[1]?.attachment));
  checkTrue('C112 the image block has no inline data variant',
    !has(content[1], 'data'), JSON.stringify(content[1]));
  check('C113 the image probe also reads to the terminal finish',
    calls.streamCompleted.includes(true) && !calls.abortObserved.includes(true), true,
    `completed=${JSON.stringify(calls.streamCompleted)} aborted=${JSON.stringify(calls.abortObserved)}`);
  check('C114 the image probe carries no sessionId',
    calls.streams.some((options) => 'sessionId' in options), false);
}
{
  const { llm } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const attachments = makeAttachments({ fail: { code: 'BLOB_FULL', message: 'store is full' } });
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
  const answer = await checkPayload(harness, { probes: { image: true } });
  check('C115 a throwing attachment store reports an error probe',
    answer.body?.probes?.image?.status, 'error');
  check('C116 the attachment failure carries its code',
    answer.body?.probes?.image?.detail, 'BLOB_FULL');
}
{
  // Both probes at once: each is its own result, and the gate order means the
  // text probe is not skipped by an image-gate outcome.
  const { llm, calls } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const attachments = makeAttachments();
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
  const answer = await checkPayload(harness, { probes: { text: true, image: true } });
  check('C117 both probes answer ok', `${answer.body?.probes?.text?.status}/${answer.body?.probes?.image?.status}`,
    'ok/ok');
  check('C118 both probes cost one generation each', calls.prepareCall.length, 2);
}

console.log('\n--- image probe: the DIRECT endpoint probe (text-only config) ---');
{
  // "Which inputs does this model take" must be answered for a text-only
  // DECLARED model too: the gate falls through to a direct gateway request
  // built from the live settings profile, with no config change at all.
  const makeSettings = (profile) => ({
    describe: () => [{ ns: 'llm-pi-ai', value: { providers: { [PROVIDER]: profile } } }],
  });
  const credentials = { resolve: async (ref) => ({ value: `key-for-${ref}` }) };
  const fetchCalls = [];
  const installFetch = (respond) => {
    fetchCalls.length = 0;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, init });
      return respond(url, init);
    };
  };
  const restoreFetch = () => { delete globalThis.fetch; };

  // 0. THE glm-5 live regression: a DECLARED-image config on a silent-drop
  // gateway must still get the direct verdict — the llm stream's inflated
  // count (its text handle beside the image) must never masquerade as image
  // support again.
  try {
    installFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'Missing' } }],
        usage: { prompt_tokens: 6 },
      }),
    }));
    const { llm, calls } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
    const attachments = makeAttachments();
    const harness = makeHarness({
      llm, webServer: makeWebServer(), attachments,
      settings: makeSettings({ api: 'openai-completions', baseURL: 'https://gw.example/v1', apiKeyEnv: 'GW_KEY' }),
      credentials,
    });
    const answer = await checkPayload(harness, { probes: { text: true, image: true } });
    check('C118e2 a declared-image config still gets the DIRECT verdict',
      answer.body?.probes?.image?.status, 'ignored');
    checkTrue('C118e3 the ignored detail names the silent drop',
      String(answer.body?.probes?.image?.detail ?? '').includes('dropped silently'),
      String(answer.body?.probes?.image?.detail));
    check('C118e4 no image message was dispatched through the llm stream',
      calls.streams.some((options) => (options.messages?.[0]?.content ?? [])
        .some((block) => block?.type === 'image')), false);
    check('C118e5 the text baseline still went through the llm stream',
      calls.prepareCall.length, 1);
  } finally { restoreFetch(); }

  // 1. Image-capable endpoint behind a text-only config: ok, image counted.
  try {
    installFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 95, prompt_tokens_details: { image_tokens: 27 } },
      }),
    }));
    const { llm, calls } = makeLlm({ info: { inputModalities: ['text'] } });
    const attachments = makeAttachments();
    const harness = makeHarness({
      llm, webServer: makeWebServer(), attachments,
      settings: makeSettings({ api: 'openai-completions', baseURL: 'https://gw.example/v1/', apiKeyEnv: 'GW_KEY' }),
      credentials,
    });
    const answer = await checkPayload(harness, { probes: { image: true } });
    check('C118f a text-only config still gets an image verdict (not a skip)',
      answer.body?.probes?.image?.status, 'ok');
    checkTrue('C118g the ok detail reports the counted image tokens',
      String(answer.body?.probes?.image?.detail ?? '').includes('27'),
      String(answer.body?.probes?.image?.detail));
    checkTrue('C118h the direct request went to the profile gateway',
      fetchCalls.length === 1 && fetchCalls[0].url === 'https://gw.example/v1/chat/completions',
      JSON.stringify(fetchCalls.map((call) => call.url)));
    checkTrue('C118i the request carries the resolved credential and the probe PNG',
      fetchCalls[0]?.init?.headers?.authorization === 'Bearer key-for-GW_KEY'
        && String(fetchCalls[0]?.init?.body ?? '').includes('data:image/png;base64,'),
      JSON.stringify(fetchCalls[0]?.init?.headers));
    check('C118j the direct probe stores NO attachment (the image is inline)',
      attachments.calls.saveImages.length, 0);
    check('C118k only the text baseline went through the llm service',
      calls.prepareCall.length, 1);
  } finally { restoreFetch(); }

  // 2. A refusing endpoint (the glm-5.3-prime live case): error with the
  // gateway's own code and message.
  try {
    installFetch(async () => ({
      ok: false,
      status: 400,
      json: async () => ({
        error: {
          code: 'invalid_parameter_error',
          message: 'The current model only supports text modality and does not support image input.',
        },
      }),
    }));
    const { llm } = makeLlm({ info: { inputModalities: ['text'] } });
    const harness = makeHarness({
      llm, webServer: makeWebServer(), attachments: makeAttachments(),
      settings: makeSettings({ api: 'openai-completions', baseURL: 'https://gw.example/v1', apiKeyEnv: 'GW_KEY' }),
      credentials,
    });
    const answer = await checkPayload(harness, { probes: { image: true } });
    check('C118l a gateway refusal is an error, not a skip',
      answer.body?.probes?.image?.status, 'error');
    checkTrue('C118m the refusal detail carries the gateway code and message',
      String(answer.body?.probes?.image?.detail ?? '').startsWith('invalid_parameter_error')
        && String(answer.body?.probes?.image?.detail ?? '').includes('only supports text modality'),
      String(answer.body?.probes?.image?.detail));
  } finally { restoreFetch(); }

  // 3. A silent-drop endpoint (the glm-5 live case): ignored.
  try {
    installFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'Missing' } }],
        usage: { prompt_tokens: 6 },
      }),
    }));
    const { llm } = makeLlm({ info: { inputModalities: ['text'] } });
    const harness = makeHarness({
      llm, webServer: makeWebServer(), attachments: makeAttachments(),
      settings: makeSettings({ api: 'openai-completions', baseURL: 'https://gw.example/v1', apiKeyEnv: 'GW_KEY' }),
      credentials,
    });
    const answer = await checkPayload(harness, { probes: { image: true } });
    check('C118n an accepted-but-uncounted image is IGNORED (direct path)',
      answer.body?.probes?.image?.status, 'ignored');
  } finally { restoreFetch(); }

  // 4. A named credential that does not resolve: an error, not a fall-back.
  try {
    installFetch(async () => { throw new Error('must not fetch'); });
    const { llm } = makeLlm({ info: { inputModalities: ['text'] } });
    const harness = makeHarness({
      llm, webServer: makeWebServer(), attachments: makeAttachments(),
      settings: makeSettings({ api: 'openai-completions', baseURL: 'https://gw.example/v1', apiKeyEnv: 'GW_KEY' }),
      credentials: { resolve: async () => undefined },
    });
    const answer = await checkPayload(harness, { probes: { image: true } });
    checkTrue('C118o an unresolvable credential is reported, not skipped',
      answer.body?.probes?.image?.status === 'error'
        && String(answer.body?.probes?.image?.detail ?? '').includes('GW_KEY'),
      String(answer.body?.probes?.image?.detail));
  } finally { restoreFetch(); }

  // 5. Not direct-probeable (no settings service): the honest skip stands.
  {
    const { llm } = makeLlm({ info: { inputModalities: ['text'] } });
    const attachments = makeAttachments();
    const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
    const answer = await checkPayload(harness, { probes: { image: true } });
    checkTrue('C118p without settings the skip keeps its reason',
      answer.body?.probes?.image?.status === 'skipped'
        && answer.body?.probes?.image?.reason === 'image-not-enabled',
      JSON.stringify(answer.body?.probes?.image));
    checkTrue('C118q the skip now says the provider cannot be probed directly',
      String(answer.body?.probes?.image?.detail ?? '').includes('cannot be probed directly'),
      String(answer.body?.probes?.image?.detail));
  }

  // 6. A non-openai-completions profile never leaves the gate.
  try {
    installFetch(async () => { throw new Error('must not fetch'); });
    const { llm } = makeLlm({ info: { inputModalities: ['text'] } });
    const harness = makeHarness({
      llm, webServer: makeWebServer(), attachments: makeAttachments(),
      settings: makeSettings({ api: 'google-generative-ai', baseURL: 'https://gw.example/v1' }),
    });
    const answer = await checkPayload(harness, { probes: { image: true } });
    checkTrue('C118r a non-completions protocol stays behind the gate',
      answer.body?.probes?.image?.status === 'skipped'
        && answer.body?.probes?.image?.reason === 'image-not-enabled',
      JSON.stringify(answer.body?.probes?.image));
  } finally { restoreFetch(); }
}

console.log('\n--- image probe: the llm-stream fallback reports completion only ---');
{
  // THE live glm-5 lesson: the gateway ACCEPTS the image request and never
  // counts the image, while pi-ai's serialization bills a text handle beside
  // the image — so the stream's input-token count inflates (6 direct vs 171
  // through the adapter) whether or not the gateway keeps the image. The
  // stream fallback therefore reports request COMPLETION only and claims no
  // drop detection; the raw image_tokens of the DIRECT probe is the one
  // exact signal (covered below by C118f–C118n).
  const { llm, calls } = makeLlm({ textInputTokens: 6, imageInputTokens: 171 });
  const attachments = makeAttachments();
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
  const answer = await checkPayload(harness, { probes: { text: true, image: true } });
  check('C118a the stream fallback reports ok on completion (no drop claim)',
    answer.body?.probes?.image?.status, 'ok');
  check('C118b the adapter token count rides along as diagnostic data',
    answer.body?.probes?.image?.inputTokens, 171);
  checkTrue('C118c no ignored wording is claimed from the stream path',
    !JSON.stringify(answer.body?.probes?.image ?? {}).includes('ignored'),
    JSON.stringify(answer.body?.probes?.image));
  check('C118c2 the stream still dispatched a real image message',
    calls.streams.some((options) => (options.messages?.[0]?.content ?? [])
      .some((block) => block?.type === 'image')), true);
}
{
  // A route whose adapter reports no usable usage count still reports ok —
  // absence of usage is a protocol limitation, not evidence of anything.
  const { llm } = makeLlm({ stream: 'noUsage' });
  const attachments = makeAttachments();
  const harness = makeHarness({ llm, webServer: makeWebServer(), attachments });
  const answer = await checkPayload(harness, { probes: { text: true, image: true } });
  check('C118e a usage-less adapter still reports ok',
    answer.body?.probes?.image?.status, 'ok');
}

// ---------------------------------------------------------------------------
// HTTP contract
// ---------------------------------------------------------------------------

console.log('\n--- route: HTTP contract ---');
{
  const { llm } = makeLlm();
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const get = await callRoute(harness, 'GET', '');
  check('C119 GET is 405', get.status, 405);
  check('C120 GET explains itself', get.body?.error, 'method not allowed');

  const badJson = await callRoute(harness, 'POST', 'not json at all');
  check('C121 unparseable JSON is 400', badJson.status, 400);
  check('C122 unparseable JSON names the problem', badJson.body?.error, 'invalid JSON body');

  const arrayJson = await callRoute(harness, 'POST', '[]');
  check('C123 a non-object JSON body is 400', arrayJson.status, 400);
  check('C124 a non-object body is an invalid body', arrayJson.body?.error, 'invalid JSON body');

  const emptyJson = await callRoute(harness, 'POST', '');
  check('C125 an empty body is 400', emptyJson.status, 400);
  check('C126 an empty body is an invalid body', emptyJson.body?.error, 'invalid JSON body');

  const noProvider = await checkPayload(harness, { provider: '  ' });
  check('C127 a blank provider is 400', noProvider.status, 400);
  check('C128 a missing route names the missing fields',
    noProvider.body?.error, 'provider and model are required');

  const noModel = await callRoute(harness, 'POST', JSON.stringify({ provider: PROVIDER }));
  check('C129 a missing model is 400', noModel.status, 400);
  check('C130 a missing model names the missing fields',
    noModel.body?.error, 'provider and model are required');

  const badLive = await checkPayload(harness, { live: 'yes' });
  check('C131 a non-boolean live is 400', badLive.status, 400);
  check('C132 a non-boolean live names the problem',
    badLive.body?.error, 'live must be a boolean');

  const huge = await callRoute(harness, 'POST', JSON.stringify({
    provider: PROVIDER,
    model: MODEL,
    padding: 'x'.repeat(17 * 1024),
  }));
  check('C133 a body over 16 KiB is 413', huge.status, 413);
  check('C134 an oversized body names the problem', huge.body?.error, 'body too large');
}

console.log('\n--- route: probes body validation ---');
{
  const { llm } = makeLlm();
  const harness = makeHarness({ llm, webServer: makeWebServer() });

  const notObject = await checkPayload(harness, { probes: 'yes' });
  check('C135 a non-object probes is 400', notObject.status, 400);
  check('C136 a non-object probes is named', notObject.body?.error, 'probes must be an object');

  const arrayProbes = await checkPayload(harness, { probes: [] });
  check('C137 an array probes is 400', arrayProbes.status, 400);
  check('C138 an array probes is not a plain object',
    arrayProbes.body?.error, 'probes must be an object');

  const nullProbes = await checkPayload(harness, { probes: null });
  check('C139 a null probes is 400', nullProbes.status, 400);
  check('C140 a null probes is not a plain object',
    nullProbes.body?.error, 'probes must be an object');

  const badText = await checkPayload(harness, { probes: { text: 'yes' } });
  check('C141 a non-boolean probes.text is 400', badText.status, 400);
  check('C142 a non-boolean probes.text is named',
    badText.body?.error, 'probes.text must be a boolean');

  const badImage = await checkPayload(harness, { probes: { image: 1 } });
  check('C143 a non-boolean probes.image is 400', badImage.status, 400);
  check('C144 a non-boolean probes.image is named',
    badImage.body?.error, 'probes.image must be a boolean');
}
{
  // Unknown keys inside probes are ignored: a newer client may send one.
  const { llm, calls } = makeLlm();
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { probes: { text: true, vision: true } });
  check('C145 unknown probe keys are ignored', answer.status, 200);
  check('C146 the known probe still ran', answer.body?.probes?.text?.status, 'ok');
  check('C147 no vision probe is reported', has(answer.body?.probes, 'vision'), false);
  check('C148 the known probe generated once', calls.prepareCall.length, 1);
}

console.log('\n--- route: the deprecated top-level live alias ---');
{
  const { llm, calls } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { live: true });
  check('C149 live:true answers 200', answer.status, 200);
  check('C150 live:true runs the text probe', answer.body?.probes?.text?.status, 'ok');
  check('C151 live:true does NOT run the image probe',
    has(answer.body?.probes, 'image'), false);
  check('C152 live:true generated exactly once', calls.prepareCall.length, 1);
  check('C153 live:true leaves the declared block intact',
    answer.body?.declared?.status, 'declared');
}
{
  // `live: false` (the stale client's default) must not run anything.
  const { llm, calls } = makeLlm();
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const answer = await checkPayload(harness, { live: false });
  check('C154 live:false runs no probe', has(answer.body, 'probes'), false);
  check('C155 live:false generates nothing', calls.prepareCall.length, 0);
}

console.log('\n--- route: service readiness ---');
{
  const { llm } = makeLlm();
  const harness = makeHarness({ llm, webServer: makeWebServer(), includeLlm: false });
  const noService = await checkPayload(harness, {});
  check('C156 no llm service is 503', noService.status, 503);
  check('C157 no llm service names the problem', noService.body?.error, 'llm service unavailable');
}
{
  const { llm } = makeLlm({ withoutPrepareCall: true });
  const harness = makeHarness({ llm, webServer: makeWebServer() });
  const noProbe = await checkPayload(harness, {});
  check('C158 listing works on an adapter that cannot generate', noProbe.status, 200);
  const withProbe = await checkPayload(harness, { probes: { text: true } });
  check('C159 a requested probe without prepareCall is 503', withProbe.status, 503);
  check('C160 the probe refusal names the service', withProbe.body?.error, 'llm service unavailable');
}

// ---------------------------------------------------------------------------
// Tool action "check"
// ---------------------------------------------------------------------------

console.log('\n--- tool action: check ---');
{
  const { llm } = makeLlm({ info: { inputModalities: ['text'] } });
  const harness = makeHarness({ llm });
  const tool = harness.tools.find((candidate) => candidate.name === 'model_manager');
  checkTrue('C161 the model_manager tool is registered', tool !== undefined, 'no tool');
  check('C162 the action enum accepts check',
    tool?.parameters?.properties?.action?.enum?.includes('check'), true);
  check('C163 the schema exposes provider',
    tool?.parameters?.properties?.provider?.type, 'string');
  check('C164 the schema exposes model',
    tool?.parameters?.properties?.model?.type, 'string');
  check('C165 the schema exposes the probe enum',
    JSON.stringify(tool?.parameters?.properties?.probe?.enum),
    JSON.stringify(['none', 'text', 'image', 'both']));
  check('C166 the probe parameter is a string',
    tool?.parameters?.properties?.probe?.type, 'string');
  checkTrue('C167 the probe description states the one-token cost',
    typeof tool?.parameters?.properties?.probe?.description === 'string'
      && tool.parameters.properties.probe.description.includes('one token'),
    tool?.parameters?.properties?.probe?.description);
  check('C168 the deprecated live param is still accepted',
    tool?.parameters?.properties?.live?.type, 'boolean');
  checkTrue('C169 the live description is marked deprecated',
    typeof tool?.parameters?.properties?.live?.description === 'string'
      && tool.parameters.properties.live.description.toLowerCase().includes('deprecated'),
    tool?.parameters?.properties?.live?.description);
  check('C170 the schema stays closed', tool?.parameters?.additionalProperties, false);
  checkTrue('C171 the description documents the check action',
    typeof tool?.description === 'string' && tool.description.includes('action "check"'),
    'description does not mention action "check"');
  checkTrue('C172 the description documents the probe parameter',
    typeof tool?.description === 'string' && tool.description.includes('probe'),
    'description does not mention probe');

  const text = await tool.execute({ action: 'check', provider: PROVIDER, model: MODEL });
  checkTrue('C173 the check action answers a string', typeof text === 'string', typeof text);
  checkTrue('C174 the report names the route', text.includes(`${PROVIDER}/${MODEL}`), text);
  checkTrue('C175 the report carries the declaration', text.includes('declared   : text'), text);
  checkTrue('C176 the report calls it a config statement',
    text.includes('config'), text);
  checkTrue('C177 the report carries the registered flag', text.includes('registered : yes'), text);
  checkTrue('C178 the report carries NO verdict line', !text.includes('verdict'), text);
  checkTrue('C179 the report omits probes when probe is none',
    !text.includes('probes     :'), text);

  const withProbe = await tool.execute({ action: 'check', provider: PROVIDER, model: MODEL, probe: 'text' });
  checkTrue('C180 a text tool probe reports the probe line',
    /probes\s+: text ok \(\d+ ms\)/.test(withProbe), withProbe);
  checkTrue('C181 the probed report still carries no verdict',
    !withProbe.includes('verdict'), withProbe);

  const deprecated = await tool.execute({ action: 'check', provider: PROVIDER, model: MODEL, live: true });
  checkTrue('C182 the deprecated live flag still pings',
    /probes\s+: text ok/.test(deprecated), deprecated);

  const none = await tool.execute({ action: 'check', provider: PROVIDER, model: MODEL, probe: 'none' });
  checkTrue('C183 an explicit none beats a stale live flag',
    !none.includes('probes     :'), none);

  const usage = await tool.execute({ action: 'check' });
  checkTrue('C184 a check without provider/model returns the usage line',
    usage.startsWith('usage: model_manager'), usage);
  checkTrue('C185 the usage line asks for both fields',
    usage.includes('provider') && usage.includes('model'), usage);
  checkTrue('C186 the usage line documents probe', usage.includes('probe'), usage);
  checkTrue('C187 the usage line states the at-most-one-token cost',
    usage.includes('one token'), usage);

  const noModelText = await tool.execute({ action: 'check', provider: PROVIDER });
  checkTrue('C188 a check with only a provider returns the usage line',
    noModelText.startsWith('usage: model_manager'), noModelText);
}
{
  // probe: 'both' runs both probes, and the report shows each outcome.
  const { llm, calls } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const attachments = makeAttachments();
  const harness = makeHarness({ llm, attachments });
  const tool = harness.tools.find((candidate) => candidate.name === 'model_manager');
  const text = await tool.execute({ action: 'check', provider: PROVIDER, model: MODEL, probe: 'both' });
  check('C189 probe:both generates twice', calls.prepareCall.length, 2);
  check('C190 probe:both stores one attachment', attachments.calls.saveImages.length, 1);
  checkTrue('C191 the report carries both probe outcomes',
    /probes\s+: text ok \(\d+ ms\) · image ok \(\d+ ms\)/.test(text), text);
  checkTrue('C192 the report names the declaration', text.includes('declared   : text, image'), text);
  checkTrue('C193 the both report carries no verdict', !text.includes('verdict'), text);
}
{
  // probe:'image' alone still reports the declaration and skips text.
  const { llm, calls } = makeLlm({ info: { inputModalities: ['text'] } });
  const harness = makeHarness({ llm });
  const tool = harness.tools.find((candidate) => candidate.name === 'model_manager');
  const text = await tool.execute({ action: 'check', provider: PROVIDER, model: MODEL, probe: 'image' });
  check('C194 probe:image runs only the text baseline on a text-only config',
    calls.prepareCall.length, 1);
  checkTrue('C195 the image skip is reported with its reason',
    text.includes('image skipped (image-not-enabled)'), text);
  checkTrue('C196 the text baseline it ran is reported as a text probe',
    text.includes('text ok'), text);
}
{
  const harness = makeHarness({ includeLlm: false });
  const tool = harness.tools.find((candidate) => candidate.name === 'model_manager');
  const text = await tool.execute({ action: 'check', provider: PROVIDER, model: MODEL });
  checkTrue('C197 the tool degrades without an llm service',
    typeof text === 'string' && text.includes('unavailable'), text);
}

// ---------------------------------------------------------------------------
// Optional route arming
// ---------------------------------------------------------------------------

console.log('\n--- optional route: headless apply, then a late service ---');
{
  const { llm } = makeLlm({ info: { inputModalities: ['text', 'image'] } });
  const webServer = makeWebServer();
  const harness = makeHarness({ llm, webServer, includeWebServer: false });
  check('C198 apply succeeds with no webServer service', harness.tools.length, 1);
  check('C199 no route is registered yet', webServer.registered.length, 0);

  const handler = harness.handlers.get('internal/service');
  checkTrue('C200 apply listens for internal/service', typeof handler === 'function',
    'no internal/service handler');
  handler('tools');
  check('C201 an unrelated service does not arm the route', webServer.registered.length, 0);

  // The tool is the headless fallback and must work before the route exists.
  const tool = harness.tools.find((candidate) => candidate.name === 'model_manager');
  const text = await tool.execute({ action: 'check', provider: PROVIDER, model: MODEL });
  checkTrue('C202 the tool check works headless', text.includes('declared   : text, image'), text);

  // Cordis announces readiness; the service appears and the route arms.
  harness.services.webServer = webServer;
  handler('webServer');
  check('C203 a late webServer arms the route', webServer.registered.length, 1);
  check('C204 the late route uses the exact path',
    webServer.registered[0]?.path, plugin.CHECK_ROUTE_PATH);
  check('C205 the late route uses an exact registration',
    webServer.registered[0]?.kind, 'exact');
  checkTrue('C206 the late route serves the check API',
    typeof webServer.registered[0]?.handler === 'function', 'no handler');
  const answer = await checkPayload(harness, {});
  check('C207 the late route answers', answer.body?.declared?.status, 'declared');
}

console.log('\n--- optional route: present at apply, armed exactly once ---');
{
  const { llm } = makeLlm();
  const webServer = makeWebServer();
  const harness = makeHarness({ llm, webServer });
  check('C208 a webServer present at apply arms the route immediately',
    webServer.registered.length, 1);
  const handler = harness.handlers.get('internal/service');
  handler('webServer');
  handler('webServer');
  check('C209 repeated internal/service events do not double-register',
    webServer.registered.length, 1);
  check('C210 the registration survived the repeated events',
    webServer.registered[0]?.path, plugin.CHECK_ROUTE_PATH);
  checkTrue('C211 the double-arm guard is silent after the first arm',
    harness.logs.filter((entry) => String(entry[1]).includes('check route not registered')).length === 0,
    JSON.stringify(harness.logs.filter((entry) => String(entry[1]).includes('check route'))));
}

console.log(`\nTALLY: ${passed} passed, ${failed} failed`);