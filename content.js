// Content script for LinkedIn Sales Navigator: enlarges profile images and
// adds a name-origin badge next to each person's name.

// ---------- Profile image size ----------

const style = document.createElement('style');
document.documentElement.appendChild(style);

function applySize(size) {
  style.textContent = `
    .presence-entity--size-4 {
      width: ${size}px !important;
      height: ${size}px !important;
    }
    .artdeco-entity-lockup--size-4 .artdeco-entity-lockup__image--type-circle img {
      width: ${size}px !important;
      height: ${size}px !important;
    }
    .snz-origin-badge {
      display: inline-block;
      margin-left: 6px;
      padding: 1px 8px;
      border-radius: 10px;
      background: #e8f0fe;
      color: #0a50a8;
      border: 1px solid #b6cdf5;
      font-size: 11px;
      font-weight: 600;
      line-height: 16px;
      white-space: nowrap;
      vertical-align: middle;
      cursor: default;
    }
  `;
}

chrome.storage.sync.get({ size: DEFAULT_IMAGE_SIZE }, ({ size }) =>
  applySize(size)
);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.size) {
    applySize(changes.size.newValue ?? DEFAULT_IMAGE_SIZE);
  }
});

// ---------- Name origin badges ----------

const NAME_SELECTOR = '[data-anonymize="person-name"]';
const BADGE_CLASS = 'snz-origin-badge';
const SCAN_DEBOUNCE_MS = 300; // wait for the page to settle before scanning
const FLUSH_DELAY_MS = 400; // gather names into one lookup request

const origins = new Map(); // display name -> origin | 'pending' | 'failed'
let queue = [];
let generation = 0; // bumped whenever the origin settings change
let flushTimer = null;
let scanTimer = null;

// "Dr. Jane van Dyk, PhD (She/Her)" -> { firstName: "Jane", lastName: "van Dyk" }
function splitName(raw) {
  const cleaned = raw
    .replace(/\(.*?\)/g, ' ')
    .split(/[,|]/)[0]
    .replace(/[^\p{L}\p{M}\s'.-]/gu, ' ')
    .replace(/^\s*(dr|mr|mrs|ms|prof)\.?\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = cleaned.split(' ');
  if (parts.length < 2) return null;
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

function renderBadge(el, name, origin) {
  let badge = el.nextElementSibling;
  if (!badge || !badge.classList.contains(BADGE_CLASS)) {
    badge = document.createElement('span');
    badge.className = BADGE_CLASS;
    el.insertAdjacentElement('afterend', badge);
  }
  badge.dataset.name = name;
  badge.textContent = countryName(origin.country);

  const details = [];
  if (origin.region) details.push(origin.region);
  if (origin.probability != null) {
    details.push(`${Math.round(origin.probability * 100)}% likely`);
  }
  if (origin.confidence) details.push(`${origin.confidence} confidence`);
  if (origin.countryAlt) details.push(`alt: ${countryName(origin.countryAlt)}`);
  const source = origin.source || 'Namsor';
  badge.title = `Name origin estimate (${source}): ${details.join(' · ')}`;
}

function removeBadge(el) {
  const badge = el.nextElementSibling;
  if (badge && badge.classList.contains(BADGE_CLASS)) badge.remove();
}

function scan() {
  for (const el of document.querySelectorAll(NAME_SELECTOR)) {
    const name = el.textContent.trim();
    if (!name) continue;

    const badge = el.nextElementSibling;
    if (badge?.classList.contains(BADGE_CLASS) && badge.dataset.name === name) {
      continue;
    }

    const known = origins.get(name);
    if (known && typeof known === 'object') {
      renderBadge(el, name, known);
      continue;
    }
    removeBadge(el); // stale badge from a previous name in a reused element
    if (known) continue; // pending or failed

    const person = splitName(name);
    if (!person) {
      origins.set(name, 'failed');
      continue;
    }
    origins.set(name, 'pending');
    queue.push({ name, ...person });
  }

  if (queue.length && !flushTimer) flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
}

function flush() {
  flushTimer = null;
  const batch = queue;
  queue = [];
  if (!batch.length) return;

  const sentGeneration = generation;
  chrome.runtime.sendMessage(
    {
      type: 'lookupOrigins',
      people: batch.map(({ firstName, lastName }) => ({ firstName, lastName })),
    },
    (response) => {
      // The origin settings changed while this was in flight; the names have
      // already been re-queued against the new settings.
      if (sentGeneration !== generation) return;
      if (chrome.runtime.lastError || !response?.ok) {
        console.warn(
          '[Name origin] Lookup failed:',
          chrome.runtime.lastError?.message || response?.error
        );
        batch.forEach((p) => origins.set(p.name, 'failed'));
        return;
      }
      batch.forEach((p, i) => {
        const origin = response.results[i];
        origins.set(p.name, origin?.country ? origin : 'failed');
      });
      scan();
    }
  );
}

function scheduleScan() {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scan, SCAN_DEBOUNCE_MS);
}

// Switching provider, model, effort or API key in the popup re-checks every
// name on the page without a reload.
function resetOrigins() {
  generation++;
  origins.clear();
  queue = [];
  document.querySelectorAll(`.${BADGE_CLASS}`).forEach((b) => b.remove());
  scheduleScan();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ORIGIN_SETTING_KEYS.some((k) => k in changes)) {
    resetOrigins();
  }
});

new MutationObserver(scheduleScan).observe(document.body, {
  childList: true,
  subtree: true,
  characterData: true,
});
scan();
