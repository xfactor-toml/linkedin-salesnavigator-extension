// Popup: profile image size, name-origin settings, and the Namsor vs Claude
// comparison.

// ---------- Profile image size ----------

const MIN = 32;
const MAX = 400;

const range = document.getElementById('range');
const number = document.getElementById('number');
const reset = document.getElementById('reset');

function show(size) {
  range.value = size;
  number.value = size;
}

function save(value) {
  const size = Math.min(MAX, Math.max(MIN, Math.round(Number(value))));
  if (!Number.isFinite(size)) return;
  range.value = size;
  chrome.storage.sync.set({ size });
  return size;
}

chrome.storage.sync.get({ size: DEFAULT_IMAGE_SIZE }, ({ size }) => show(size));

range.addEventListener('input', () => {
  number.value = range.value;
});
// Save when the slider is released, to stay under the storage write rate limit.
range.addEventListener('change', () => save(range.value));

number.addEventListener('change', () => {
  const size = save(number.value);
  if (size !== undefined) number.value = size;
});

reset.textContent = `Reset to ${DEFAULT_IMAGE_SIZE}`;
reset.addEventListener('click', () => show(save(DEFAULT_IMAGE_SIZE)));

// ---------- Name origin source ----------

const CUSTOM_MODEL = 'custom';

const provider = document.getElementById('provider');
const namsorKey = document.getElementById('namsorKey');
const apiKey = document.getElementById('apiKey');
const model = document.getElementById('model');
const customModel = document.getElementById('customModel');
const effort = document.getElementById('effort');
const compareNames = document.getElementById('compareNames');
const compareButton = document.getElementById('compare');
const compareOutput = document.getElementById('compareOutput');

function saveSetting(values) {
  chrome.storage.local.set(values);
  compareOutput.replaceChildren(); // results no longer match the settings
}

function showModel() {
  customModel.hidden = model.value !== CUSTOM_MODEL;
}

function saveModel() {
  const value =
    model.value === CUSTOM_MODEL ? customModel.value.trim() : model.value;
  if (value) saveSetting({ anthropicModel: value });
}

chrome.storage.local.get(DEFAULT_ORIGIN_SETTINGS, (settings) => {
  provider.value = settings.originProvider;
  namsorKey.value = settings.namsorApiKey;
  apiKey.value = settings.anthropicApiKey;
  effort.value = settings.anthropicEffort;

  const listed = [...model.options].some(
    (o) => o.value === settings.anthropicModel && o.value !== CUSTOM_MODEL
  );
  model.value = listed ? settings.anthropicModel : CUSTOM_MODEL;
  if (!listed) customModel.value = settings.anthropicModel;

  showModel();
});

provider.addEventListener('change', () =>
  saveSetting({ originProvider: provider.value })
);

// Saved on every keystroke: closing the popup does not fire a change event.
namsorKey.addEventListener('input', () =>
  saveSetting({ namsorApiKey: namsorKey.value.trim() })
);
apiKey.addEventListener('input', () =>
  saveSetting({ anthropicApiKey: apiKey.value.trim() })
);

model.addEventListener('change', () => {
  showModel();
  if (model.value === CUSTOM_MODEL) customModel.focus();
  saveModel();
});
customModel.addEventListener('input', saveModel);

effort.addEventListener('change', () =>
  saveSetting({ anthropicEffort: effort.value })
);

// ---------- Compare Namsor vs Claude ----------

const MAX_COMPARE_NAMES = 10;

function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function showCompareMessage(text, className) {
  compareOutput.replaceChildren(element('p', text, className));
}

// "Jane van Dyk" -> { name, firstName: "Jane", lastName: "van Dyk" }
function parseNames(text) {
  return text
    .split(/[\n,]/)
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .map((name) => {
      const parts = name.split(' ');
      return {
        name,
        firstName: parts[0],
        lastName: parts.slice(1).join(' '),
      };
    });
}

function originCell(outcome, i) {
  const origin = outcome.results?.[i];
  if (!origin?.country) return element('td', '—');

  const cell = element('td', countryName(origin.country));
  const details = [];
  if (origin.probability != null) {
    details.push(`${Math.round(origin.probability * 100)}%`);
  }
  if (origin.confidence) details.push(origin.confidence);
  if (origin.countryAlt) details.push(`alt ${countryName(origin.countryAlt)}`);
  if (details.length) cell.append(element('small', details.join(' · ')));
  return cell;
}

function showComparison(people, { namsor, claude }) {
  const bothAnswered = Boolean(namsor.results && claude.results);
  const nodes = [];

  if (namsor.results || claude.results) {
    const table = element('table');
    const head = table.createTHead().insertRow();
    head.append(element('th', 'Name'), element('th', 'Namsor'), element('th', 'Claude'));

    const body = table.createTBody();
    let agreed = 0;
    people.forEach((person, i) => {
      const row = body.insertRow();
      row.append(element('td', person.name), originCell(namsor, i), originCell(claude, i));
      if (!bothAnswered) return;
      const same =
        (namsor.results[i]?.country || null) === (claude.results[i]?.country || null);
      if (same) agreed++;
      else row.className = 'differs';
    });
    nodes.push(table);

    if (bothAnswered) {
      nodes.push(
        element('p', `Same country for ${agreed} of ${people.length}. Differences are highlighted.`)
      );
    }
  }

  if (namsor.error) nodes.push(element('p', `Namsor: ${namsor.error}`, 'error'));
  if (claude.error) nodes.push(element('p', `Claude: ${claude.error}`, 'error'));
  compareOutput.replaceChildren(...nodes);
}

compareButton.addEventListener('click', () => {
  const people = parseNames(compareNames.value);
  if (!people.length) {
    showCompareMessage('Enter at least one name.', 'error');
    return;
  }
  if (people.length > MAX_COMPARE_NAMES) {
    showCompareMessage(`Compare up to ${MAX_COMPARE_NAMES} names at a time.`, 'error');
    return;
  }
  const incomplete = people.filter((p) => !p.lastName).map((p) => p.name);
  if (incomplete.length) {
    showCompareMessage(
      `Needs a first and last name: ${incomplete.join(', ')}`,
      'error'
    );
    return;
  }

  compareButton.disabled = true;
  showCompareMessage('Comparing…');

  chrome.runtime.sendMessage(
    {
      type: 'compareOrigins',
      people: people.map(({ firstName, lastName }) => ({ firstName, lastName })),
    },
    (response) => {
      compareButton.disabled = false;
      if (chrome.runtime.lastError || !response?.ok) {
        showCompareMessage(
          chrome.runtime.lastError?.message || response?.error || 'Comparison failed',
          'error'
        );
        return;
      }
      showComparison(people, response.results);
      // The popup is capped at 600px tall, so the table can land below the fold.
      compareOutput.scrollIntoView({ block: 'nearest' });
    }
  );
});
