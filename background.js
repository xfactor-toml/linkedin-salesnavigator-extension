// Service worker: looks up name origins for the content script and the popup,
// through Namsor or the Anthropic API, and caches the results.

importScripts('shared.js');

const NAMSOR_URL = 'https://v2.namsor.com/NamSorAPIv2/api2/json/originBatch';
const NAMSOR_BATCH_SIZE = 100;

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const CLAUDE_BATCH_SIZE = 25;
const CLAUDE_MAX_ATTEMPTS = 3;

const CACHE_PREFIX = 'origin:';

const loadSettings = () => chrome.storage.local.get(DEFAULT_ORIGIN_SETTINGS);

// ---------- Namsor ----------

async function fetchNamsorOrigins(people, settings) {
  if (!settings.namsorApiKey) {
    throw new Error('Add your Namsor API key in the extension popup');
  }

  const res = await fetch(NAMSOR_URL, {
    method: 'POST',
    headers: {
      'X-API-KEY': settings.namsorApiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      personalNames: people.map((p, i) => ({
        id: String(i),
        firstName: p.firstName,
        lastName: p.lastName,
      })),
    }),
  });
  if (!res.ok) {
    // Namsor explains failures (quota reached, key disabled) in a plain-text body.
    const detail = (await res.text().catch(() => '')).trim().slice(0, 200);
    throw new Error(
      `Namsor returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`
    );
  }
  const data = await res.json();
  const names = Array.isArray(data?.personalNames) ? data.personalNames : [];
  return people.map((p, i) => {
    const r = names.find((n) => n.id === String(i)) || {};
    return {
      country: r.countryOrigin || null,
      countryAlt: r.countryOriginAlt || null,
      region: r.subRegionOrigin || r.regionOrigin || null,
      probability: r.probabilityCalibrated ?? null,
    };
  });
}

// ---------- Claude (Anthropic API) ----------

const CLAUDE_SYSTEM_PROMPT = `You estimate where personal names come from, for a tool that shows a name-origin hint next to each person in a list.

The user message is a JSON array of names. For each one, estimate the country the name most likely originates from, judging by the linguistic and cultural origin of the first and last name together. This is about the origin of the name itself, not where the person lives or their citizenship.

Return exactly one result per input name, carrying the same id:
- country: ISO 3166-1 alpha-2 code of the most likely country of origin, e.g. "IT". Use "" when the name gives no real signal.
- countryAlt: alpha-2 code of the second most likely country, or "" when there is no sensible runner-up.
- region: the UN geoscheme subregion that country belongs to, e.g. "Southern Europe". Use "" when country is "".
- confidence: "high" when the name points clearly to one country, "medium" when it is common to a few countries, "low" when it is little more than a guess.`;

const CLAUDE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          country: { type: 'string' },
          countryAlt: { type: 'string' },
          region: { type: 'string' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
        required: ['id', 'country', 'countryAlt', 'region', 'confidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
};

const countryCode = (value) =>
  /^[A-Za-z]{2}$/.test(value || '') ? value.toUpperCase() : null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestClaude(body, apiKey) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2026-10-21',
        // The API rejects requests that carry a browser Origin without this.
        'anthropic-dangerous-direct-browser-access': 'true',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (res.ok) return res;

    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < CLAUDE_MAX_ATTEMPTS) {
      await sleep(1000 * attempt);
      continue;
    }
    const error = await res.json().catch(() => null);
    throw new Error(
      `Claude API returned HTTP ${res.status}: ${error?.error?.message || res.statusText}`
    );
  }
}

// Collects the text and stop reason from a streamed (SSE) Messages response.
// Thinking blocks are skipped; only text deltas carry the JSON answer.
async function readClaudeStream(res) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let text = '';
  let stopReason = null;

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const event = JSON.parse(line.slice(5));
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        text += event.delta.text;
      } else if (event.type === 'message_delta') {
        stopReason = event.delta.stop_reason ?? stopReason;
      } else if (event.type === 'error') {
        throw new Error(`Claude API error: ${event.error.message}`);
      }
    }
  }
  return { text, stopReason };
}

async function fetchClaudeOrigins(people, settings) {
  if (!settings.anthropicApiKey) {
    throw new Error('Add your Anthropic API key in the extension popup');
  }

  // Streamed so the response starts arriving at once: Chrome kills a service
  // worker whose fetch() gets no response for 30 seconds, which a slow
  // model/effort combination could otherwise hit.
  const res = await requestClaude(
    {
      model: settings.anthropicModel,
      max_tokens: 32000,
      stream: true,
      system: CLAUDE_SYSTEM_PROMPT,
      output_config: {
        effort: settings.anthropicEffort,
        format: { type: 'json_schema', schema: CLAUDE_OUTPUT_SCHEMA },
      },
      messages: [
        {
          role: 'user',
          content: JSON.stringify(
            people.map((p, i) => ({
              id: i,
              firstName: p.firstName,
              lastName: p.lastName,
            }))
          ),
        },
      ],
    },
    settings.anthropicApiKey
  );

  const { text, stopReason } = await readClaudeStream(res);
  if (stopReason !== 'end_turn') {
    throw new Error(`Claude stopped before finishing (${stopReason})`);
  }

  let results;
  try {
    ({ results } = JSON.parse(text));
  } catch {
    throw new Error('Claude returned a response that is not valid JSON');
  }
  if (!Array.isArray(results)) results = [];
  return people.map((p, i) => {
    const r = results.find((n) => n.id === i) || {};
    return {
      country: countryCode(r.country),
      countryAlt: countryCode(r.countryAlt),
      region: r.region || null,
      probability: null,
      confidence: r.confidence || null,
      source: settings.anthropicModel,
    };
  });
}

// ---------- Lookup ----------

async function getProvider() {
  const settings = await loadSettings();
  if (settings.originProvider === 'claude') {
    return {
      // Cached per model and effort, so changing either re-checks names.
      cacheScope: `claude:${settings.anthropicModel}:${settings.anthropicEffort}:`,
      batchSize: CLAUDE_BATCH_SIZE,
      fetchOrigins: (people) => fetchClaudeOrigins(people, settings),
    };
  }
  return {
    cacheScope: '',
    batchSize: NAMSOR_BATCH_SIZE,
    fetchOrigins: (people) => fetchNamsorOrigins(people, settings),
  };
}

// Takes [{ firstName, lastName }], returns origins in the same order.
// Results are cached so each name is only ever billed once per provider.
async function lookup(people) {
  const provider = await getProvider();
  const keys = people.map(
    (p) =>
      CACHE_PREFIX +
      provider.cacheScope +
      `${p.firstName}|${p.lastName}`.toLowerCase()
  );
  const cached = await chrome.storage.local.get(keys);
  const results = keys.map((k) => cached[k] || null);

  const missing = [];
  results.forEach((r, i) => {
    if (!r) missing.push(i);
  });

  for (let start = 0; start < missing.length; start += provider.batchSize) {
    const indexes = missing.slice(start, start + provider.batchSize);
    const origins = await provider.fetchOrigins(indexes.map((i) => people[i]));
    const toStore = {};
    indexes.forEach((i, n) => {
      results[i] = origins[n];
      toStore[keys[i]] = origins[n];
    });
    // A full cache must not discard results that have already been paid for.
    await chrome.storage.local.set(toStore).catch((err) => {
      console.warn('[Name origin] Could not cache results:', err);
    });
  }
  return results;
}

// Runs the same names through both providers for the popup's comparison.
// Skips the cache so it always exercises the current settings, and reports
// each provider separately so one failing does not hide the other.
async function compare(people) {
  const settings = await loadSettings();
  const [namsor, claude] = await Promise.allSettled([
    fetchNamsorOrigins(people, settings),
    fetchClaudeOrigins(people, settings),
  ]);
  const outcome = (settled) =>
    settled.status === 'fulfilled'
      ? { results: settled.value }
      : { error: String(settled.reason?.message || settled.reason) };
  return { namsor: outcome(namsor), claude: outcome(claude) };
}

const HANDLERS = new Map([
  ['lookupOrigins', lookup],
  ['compareOrigins', compare],
]);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = HANDLERS.get(msg?.type);
  if (!handler || !Array.isArray(msg.people)) return;
  handler(msg.people)
    .then((results) => sendResponse({ ok: true, results }))
    .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
  return true; // keep the channel open for the async response
});
