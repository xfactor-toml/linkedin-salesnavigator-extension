// Exercises background.js in Node with a mocked chrome.* and fetch.
// No network access and no API keys needed. Run with: node tests/background.test.js
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const source = read('background.js');

function makeEnv(initialStore = {}) {
  const store = { ...initialStore };
  let listener;
  const calls = [];
  const env = {
    store,
    calls,
    responders: [],
    chrome: {
      storage: {
        local: {
          async get(query) {
            if (Array.isArray(query)) {
              return Object.fromEntries(query.filter((k) => k in store).map((k) => [k, store[k]]));
            }
            return Object.fromEntries(
              Object.entries(query).map(([k, d]) => [k, k in store ? store[k] : d])
            );
          },
          async set(values) {
            Object.assign(store, values);
          },
        },
      },
      runtime: { onMessage: { addListener: (fn) => (listener = fn) } },
    },
    async fetch(url, init) {
      calls.push({ url, init, body: JSON.parse(init.body) });
      const responder = env.responders.shift();
      if (!responder) throw new Error('unexpected fetch');
      return responder(url, init);
    },
    send(msg) {
      return new Promise((resolve) => {
        const kept = listener(msg, {}, resolve);
        if (kept !== true) resolve(undefined);
      });
    },
  };
  let context;
  context = vm.createContext({
    chrome: env.chrome,
    fetch: env.fetch,
    setTimeout: (fn) => setTimeout(fn, 0), // no real backoff in tests
    TextDecoderStream,
    console: { ...console, warn() {} },
    importScripts: (file) => vm.runInContext(read(file), context, { filename: file }),
  });
  vm.runInContext(source, context, { filename: 'background.js' });
  return env;
}

// Builds an SSE response, split into awkward chunks to stress the line buffer.
function sseResponse(events, { chunkSize = 7, eol = '\n' } = {}) {
  const raw = events
    .map((e) => `event: ${e.type}${eol}data: ${JSON.stringify(e)}${eol}${eol}`)
    .join('');
  const bytes = new TextEncoder().encode(raw);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function claudeEvents(results, stopReason = 'end_turn') {
  const json = JSON.stringify({ results });
  const half = Math.floor(json.length / 2);
  return [
    { type: 'message_start', message: { id: 'msg_1', type: 'message' } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'abc' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'ping' },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: json.slice(0, half) } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: json.slice(half) } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 40 } },
    { type: 'message_stop' },
  ];
}

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const CLAUDE = { originProvider: 'claude', anthropicApiKey: 'sk-ant-test' };
const NAMSOR = { namsorApiKey: 'namsor-test' };
const people = [
  { firstName: 'Giulia', lastName: 'Rossi' },
  { firstName: 'Kenji', lastName: 'Tanaka' },
];

const tests = {
  async 'namsor stays the default and keeps its cache keys'() {
    const env = makeEnv(NAMSOR);
    env.responders.push(() =>
      jsonResponse(200, {
        personalNames: [
          { id: '1', countryOrigin: 'JP', subRegionOrigin: 'Eastern Asia', probabilityCalibrated: 0.9 },
          { id: '0', countryOrigin: 'IT', countryOriginAlt: 'ES', regionOrigin: 'Europe', probabilityCalibrated: 0.7 },
        ],
      })
    );
    const res = await env.send({ type: 'lookupOrigins', people });
    assert.equal(res.ok, true);
    assert.equal(env.calls[0].url.includes('namsor.com'), true);
    assert.equal(env.calls[0].init.headers['X-API-KEY'], 'namsor-test');
    assert.deepEqual(res.results.map((r) => r.country), ['IT', 'JP']);
    assert.deepEqual(Object.keys(env.store).filter((k) => k.startsWith('origin:')).sort(), ['origin:giulia|rossi', 'origin:kenji|tanaka']);
  },

  async 'claude request shape, defaults, parsing and caching'() {
    const env = makeEnv(CLAUDE);
    env.responders.push(() =>
      sseResponse(
        claudeEvents([
          { id: 1, country: 'jp', countryAlt: '', region: 'Eastern Asia', confidence: 'high' },
          { id: 0, country: 'IT', countryAlt: 'ES', region: 'Southern Europe', confidence: 'medium' },
        ])
      )
    );
    const res = await env.send({ type: 'lookupOrigins', people });
    assert.equal(res.ok, true, res.error);

    const { url, init, body } = env.calls[0];
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(init.headers['x-api-key'], 'sk-ant-test');
    assert.equal(init.headers['anthropic-version'], '2026-10-21');
    assert.equal(init.headers['anthropic-dangerous-direct-browser-access'], 'true');
    assert.equal(body.model, 'claude-haiku-5-5');
    assert.equal(body.output_config.effort, 'low');
    assert.equal(body.output_config.format.type, 'json_schema');
    assert.equal(body.stream, true);
    for (const banned of ['temperature', 'top_p', 'top_k', 'thinking', 'fallbacks']) {
      assert.equal(banned in body, false, `${banned} must not be sent`);
    }
    assert.deepEqual(JSON.parse(body.messages[0].content), [
      { id: 0, firstName: 'Giulia', lastName: 'Rossi' },
      { id: 1, firstName: 'Kenji', lastName: 'Tanaka' },
    ]);

    assert.deepEqual(res.results[0], {
      country: 'IT', countryAlt: 'ES', region: 'Southern Europe',
      probability: null, confidence: 'medium', source: 'claude-haiku-5-5',
    });
    assert.equal(res.results[1].country, 'JP'); // lower-case code normalised
    assert.equal(res.results[1].countryAlt, null); // "" -> null

    assert.ok('origin:claude:claude-haiku-5-5:low:giulia|rossi' in env.store);

    // Second lookup is served from cache: no responder queued, so a fetch would throw.
    const again = await env.send({ type: 'lookupOrigins', people });
    assert.equal(again.ok, true, again.error);
    assert.equal(env.calls.length, 1);
  },

  async 'configured model and effort are sent and scope the cache'() {
    const env = makeEnv({
      ...CLAUDE,
      anthropicModel: 'claude-sonnet-5-5',
      anthropicEffort: 'high',
      'origin:claude:claude-haiku-5-5:low:giulia|rossi': { country: 'XX' },
      'origin:giulia|rossi': { country: 'YY' },
    });
    env.responders.push(() =>
      sseResponse(claudeEvents([{ id: 0, country: 'IT', countryAlt: '', region: '', confidence: 'high' }]), {
        eol: '\r\n',
        chunkSize: 3,
      })
    );
    const res = await env.send({ type: 'lookupOrigins', people: [people[0]] });
    assert.equal(res.ok, true, res.error);
    assert.equal(env.calls[0].body.model, 'claude-sonnet-5-5');
    assert.equal(env.calls[0].body.output_config.effort, 'high');
    assert.equal(res.results[0].country, 'IT');
    assert.equal(res.results[0].source, 'claude-sonnet-5-5');
  },

  async 'batches of 25 for claude'() {
    const env = makeEnv(CLAUDE);
    const many = Array.from({ length: 30 }, (_, i) => ({ firstName: `A${i}`, lastName: `B${i}` }));
    const respond = (url, init) => {
      const names = JSON.parse(JSON.parse(init.body).messages[0].content);
      return sseResponse(
        claudeEvents(names.map((n) => ({ id: n.id, country: 'FR', countryAlt: '', region: '', confidence: 'low' }))),
        { chunkSize: 64 }
      );
    };
    env.responders.push(respond, respond);
    const res = await env.send({ type: 'lookupOrigins', people: many });
    assert.equal(res.ok, true, res.error);
    assert.equal(env.calls.length, 2);
    assert.equal(JSON.parse(env.calls[0].body.messages[0].content).length, 25);
    assert.equal(JSON.parse(env.calls[1].body.messages[0].content).length, 5);
    assert.equal(res.results.every((r) => r.country === 'FR'), true);
  },

  async 'missing api key is reported without calling the API'() {
    const env = makeEnv({ originProvider: 'claude' });
    const res = await env.send({ type: 'lookupOrigins', people });
    assert.equal(res.ok, false);
    assert.match(res.error, /API key/);
    assert.equal(env.calls.length, 0);
  },

  async 'auth error surfaces the API message and is not retried'() {
    const env = makeEnv(CLAUDE);
    env.responders.push(() =>
      jsonResponse(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
    );
    const res = await env.send({ type: 'lookupOrigins', people });
    assert.equal(res.ok, false);
    assert.match(res.error, /HTTP 401: invalid x-api-key/);
    assert.equal(env.calls.length, 1);
    assert.equal(Object.keys(env.store).some((k) => k.startsWith('origin:')), false);
  },

  async 'overloaded is retried, then succeeds'() {
    const env = makeEnv(CLAUDE);
    const overloaded = () =>
      jsonResponse(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    env.responders.push(overloaded, overloaded, () =>
      sseResponse(claudeEvents([{ id: 0, country: 'IT', countryAlt: '', region: '', confidence: 'high' }]))
    );
    const res = await env.send({ type: 'lookupOrigins', people: [people[0]] });
    assert.equal(res.ok, true, res.error);
    assert.equal(env.calls.length, 3);
  },

  async 'gives up after three failed attempts'() {
    const env = makeEnv(CLAUDE);
    const limited = () =>
      jsonResponse(429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } });
    env.responders.push(limited, limited, limited);
    const res = await env.send({ type: 'lookupOrigins', people: [people[0]] });
    assert.equal(res.ok, false);
    assert.match(res.error, /HTTP 429: slow down/);
    assert.equal(env.calls.length, 3);
  },

  async 'refusal and truncation are errors, not cached'() {
    for (const reason of ['refusal', 'max_tokens']) {
      const env = makeEnv(CLAUDE);
      env.responders.push(() => sseResponse(claudeEvents([], reason)));
      const res = await env.send({ type: 'lookupOrigins', people });
      assert.equal(res.ok, false);
      assert.match(res.error, new RegExp(reason));
      assert.equal(Object.keys(env.store).some((k) => k.startsWith('origin:')), false);
    }
  },

  async 'mid-stream error event is reported'() {
    const env = makeEnv(CLAUDE);
    env.responders.push(() =>
      sseResponse([
        { type: 'message_start', message: {} },
        { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
      ])
    );
    const res = await env.send({ type: 'lookupOrigins', people });
    assert.equal(res.ok, false);
    assert.match(res.error, /Overloaded/);
  },

  async 'compareOrigins runs both providers uncached'() {
    const env = makeEnv({
      ...CLAUDE,
      ...NAMSOR,
      anthropicModel: 'claude-sonnet-5-5',
      anthropicEffort: 'medium',
      'origin:giulia|rossi': { country: 'XX' },
      'origin:claude:claude-sonnet-5-5:medium:giulia|rossi': { country: 'XX' },
    });
    const before = JSON.stringify(env.store);
    // Both requests start in parallel, so route by URL rather than by order.
    const route = (url) =>
      url.includes('namsor.com')
        ? jsonResponse(200, {
            personalNames: [
              { id: '0', countryOrigin: 'IT', countryOriginAlt: 'ES', probabilityCalibrated: 0.71 },
              { id: '1', countryOrigin: 'JP', probabilityCalibrated: 0.93 },
            ],
          })
        : sseResponse(
            claudeEvents([
              { id: 0, country: 'IT', countryAlt: 'CH', region: 'Southern Europe', confidence: 'high' },
              { id: 1, country: 'JP', countryAlt: '', region: 'Eastern Asia', confidence: 'high' },
            ])
          );
    env.responders.push(route, route);
    const res = await env.send({ type: 'compareOrigins', people });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.results.namsor.results.map((r) => r.country), ['IT', 'JP']);
    assert.deepEqual(res.results.claude.results.map((r) => r.country), ['IT', 'JP']);
    assert.equal(res.results.claude.results[0].source, 'claude-sonnet-5-5');
    assert.equal(env.calls.length, 2);
    const claudeCall = env.calls.find((c) => c.url.includes('anthropic.com'));
    assert.equal(claudeCall.body.model, 'claude-sonnet-5-5');
    assert.equal(claudeCall.body.output_config.effort, 'medium');
    assert.equal(JSON.stringify(env.store), before); // cache neither read nor written
  },

  async 'compareOrigins reports one provider failing without hiding the other'() {
    const env = makeEnv({ originProvider: 'namsor', ...NAMSOR }); // no Anthropic key
    env.responders.push(() =>
      jsonResponse(200, { personalNames: [{ id: '0', countryOrigin: 'IT' }] })
    );
    const res = await env.send({ type: 'compareOrigins', people: [people[0]] });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.results.namsor.results[0].country, 'IT');
    assert.match(res.results.claude.error, /API key/);
    assert.equal('results' in res.results.claude, false);

    const env2 = makeEnv({ ...CLAUDE, ...NAMSOR });
    const route = (url) =>
      url.includes('namsor.com')
        ? new Response('Email not Verified, or API Limit Reached, or API Key Disabled.', { status: 403 })
        : sseResponse(claudeEvents([{ id: 0, country: 'IT', countryAlt: '', region: '', confidence: 'high' }]));
    env2.responders.push(route, route);
    const res2 = await env2.send({ type: 'compareOrigins', people: [people[0]] });
    assert.equal(res2.ok, true, res2.error);
    assert.match(res2.results.namsor.error, /HTTP 403: Email not Verified, or API Limit Reached/);
    assert.equal(res2.results.claude.results[0].country, 'IT');
  },

  async 'no key is shipped in the code; a missing Namsor key is reported'() {
    for (const file of ['background.js', 'content.js', 'popup.js', 'shared.js', 'popup.html']) {
      assert.equal(/[0-9a-f]{32}/i.test(read(file)), false, 'key-like string found in ' + file);
    }
    assert.equal(/sk-ant-[A-Za-z0-9]/.test(source), false);

    const env = makeEnv(); // fresh install: Namsor source, no keys
    const res = await env.send({ type: 'lookupOrigins', people });
    assert.equal(res.ok, false);
    assert.match(res.error, /Namsor API key/);

    const both = await env.send({ type: 'compareOrigins', people });
    assert.equal(both.ok, true);
    assert.match(both.results.namsor.error, /Namsor API key/);
    assert.match(both.results.claude.error, /Anthropic API key/);
    assert.equal(env.calls.length, 0);
  },

  async 'results are still returned when the cache cannot be written'() {
    const env = makeEnv(CLAUDE);
    env.chrome.storage.local.set = async () => {
      throw new Error('QUOTA_BYTES quota exceeded');
    };
    env.responders.push(() =>
      sseResponse(claudeEvents([{ id: 0, country: 'IT', countryAlt: '', region: '', confidence: 'high' }]))
    );
    const res = await env.send({ type: 'lookupOrigins', people: [people[0]] });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.results[0].country, 'IT');
  },

  async 'malformed provider responses do not crash'() {
    const env = makeEnv(NAMSOR);
    env.responders.push(() => jsonResponse(200, {}));
    const res = await env.send({ type: 'lookupOrigins', people: [people[0]] });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.results[0].country, null);
    assert.equal(await env.send({ type: 'lookupOrigins' }), undefined); // no people
  },

  async 'unrelated messages are ignored'() {
    const env = makeEnv();
    assert.equal(await env.send({ type: 'somethingElse' }), undefined);
    assert.equal(await env.send({ type: 'toString' }), undefined);
    assert.equal(await env.send({ type: 'testOrigins', people }), undefined);
  },
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${name}\n     ${err.stack.split('\n').slice(0, 4).join('\n     ')}`);
    }
  }
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
