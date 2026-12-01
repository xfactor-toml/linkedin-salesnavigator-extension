# Sales Navigator Profile Image Zoom

A Chrome extension for LinkedIn Sales Navigator that:

- enlarges profile images to a size you choose, and
- shows a small badge next to each person's name with an estimate of the
  country the name originates from.

Name-origin estimates come from either [Namsor](https://namsor.app/) or Claude
(through the Anthropic API). You bring your own API key for whichever service
you use; no key is included in the code.

## Install

The extension is loaded unpacked; there is no build step.

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.
4. Pin the extension so its popup is easy to reach.

After changing any file, click the reload icon on the extension's card and
refresh the Sales Navigator tab.

## Set up

Click the extension icon to open the popup.

| Setting | What it does |
| --- | --- |
| Profile image size | Image width and height in pixels, 32 to 400. Default 128. |
| Name origin source | Which service the page badges use: Namsor or Claude. |
| Namsor API key | Required when the source is Namsor. From your Namsor account. |
| Anthropic API key | Required when the source is Claude. From the Anthropic Console. |
| Model | Claude model used for lookups. Default Claude Haiku 5.5. Choose **Custom model ID** to enter any other model. |
| Effort | How much reasoning Claude spends per request: low, medium, high, extra high or max. Default low. |

Settings take effect immediately. Changing the source, a key, the model or the
effort re-checks the names on any open Sales Navigator page without a reload.

Badges appear on pages under `https://www.linkedin.com/sales/`. Hover a badge
to see the region, the confidence, the runner-up country and which service
produced the estimate.

## Compare Namsor and Claude

The **Compare** section of the popup runs the same names through both services
and shows the results side by side, highlighting rows where they disagree.

- Enter one full name per line, up to 10.
- Claude uses the model and effort currently selected in the popup.
- The comparison ignores the cache, so every run is billed by both services.
- If one service fails, the other still shows its results and the error is
  printed underneath.

## Cost and caching

Each name is looked up once and the result is stored in the browser, so
revisiting a page does not bill you again.

- Namsor results are cached per name.
- Claude results are cached per name, model and effort. Changing the model or
  effort looks names up again with the new settings.
- Names are sent to Claude in batches of up to 25 per request, and to Namsor in
  batches of up to 100.

Namsor plans have a monthly quota. When it runs out, Namsor answers with
HTTP 403 until the next billing period.

## Privacy

- The names shown on the page are sent to the service you selected (Namsor or
  Anthropic) so it can estimate their origin. Nothing else from the page is
  sent.
- API keys are stored in `chrome.storage.local`: in this browser profile only,
  unencrypted, and not synced to your Google account.
- The image size is stored in `chrome.storage.sync` and follows your Chrome
  profile across devices.

A name-origin estimate is a statistical guess about a name. It says nothing
reliable about an individual's nationality, ethnicity or where they live, and
should not be used to make decisions about people.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| No badges appear | No API key for the selected source, or the lookup failed. Open the page's DevTools console and look for `[Name origin] Lookup failed`. |
| `Namsor returned HTTP 403` | Namsor quota used up, key disabled, or account email not verified. Check your Namsor account. |
| `Claude API returned HTTP 401` | The Anthropic API key is wrong or revoked. |
| `Claude API returned HTTP 400` or `404` | The model ID is wrong, or the model does not support the effort setting (for example Claude Haiku 4.5). |
| `Claude API returned HTTP 429` | Rate limit reached. Requests are retried twice before failing. |
| A name has no badge | The name has a single word, or the service found no clear origin. |

Use the **Compare** button to check that both keys work: errors from either
service are shown in the popup.

## Project layout

| File | Role |
| --- | --- |
| `manifest.json` | Extension manifest (Manifest V3). |
| `shared.js` | Defaults and helpers shared by all three contexts. |
| `background.js` | Service worker. Calls Namsor and the Anthropic API, caches results. |
| `content.js` | Runs on Sales Navigator. Resizes images and renders badges. |
| `popup.html`, `popup.js` | Settings popup and the comparison tool. |
| `tests/background.test.js` | Tests for the service worker. |

How a lookup flows:

1. `content.js` finds name elements on the page and collects new names for a
   short moment so they go out as one request.
2. It sends them to `background.js`, which returns cached results and asks the
   selected service for the rest.
3. `content.js` renders a badge next to each name that got a result.

The Anthropic request is streamed and uses a JSON schema for the output, so the
response is always machine-readable. Thinking is left at the model's default
and controlled through the effort setting.

## Development

The tests run in Node (18 or later) with no dependencies. They mock the Chrome
APIs and the network, so they need no API keys and cost nothing:

```
node tests/background.test.js
```

They cover the service worker only. The popup and the content script have no
automated tests; check them by loading the extension in Chrome.

## Permissions

| Permission | Why |
| --- | --- |
| `storage` | Saves settings and cached lookup results. |
| `https://v2.namsor.com/*` | Sends names to Namsor. |
| `https://api.anthropic.com/*` | Sends names to the Anthropic API. |
| `https://www.linkedin.com/sales/*` | Runs the content script on Sales Navigator. |
