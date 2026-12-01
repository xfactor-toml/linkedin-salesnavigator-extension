// Constants and helpers shared by the service worker, the content script and
// the popup. Loaded before each of them; see manifest.json and popup.html.

const DEFAULT_IMAGE_SIZE = 128;

// Name-origin settings. Kept in chrome.storage.local rather than sync so the
// API keys never leave this browser profile. No key is shipped in the code.
const DEFAULT_ORIGIN_SETTINGS = {
  originProvider: 'namsor', // 'namsor' | 'claude'
  namsorApiKey: '',
  anthropicApiKey: '',
  anthropicModel: 'claude-haiku-5-5',
  anthropicEffort: 'low',
};
const ORIGIN_SETTING_KEYS = Object.keys(DEFAULT_ORIGIN_SETTINGS);

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

// "IT" -> "Italy". Falls back to the code itself when it is not a valid region.
function countryName(code) {
  try {
    return regionNames.of(code) || code;
  } catch {
    return code;
  }
}
