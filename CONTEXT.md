# Google Flow Automator — Project Context

> **For AI agents:** Read this file first to understand the project, its architecture,
> current status, known issues, and how to debug.

---

## What This Is

A **Chrome Extension (Manifest V3)** that automates image generation on
**Google Flow** (`labs.google/fx/tools/image-fx` or `flow.google.com`).

It reads prompts from **Column A** of a public Google Sheet, then for each prompt:
types it into the Google Flow input field, clicks the submit arrow (→), and immediately
moves to the next prompt without waiting for the image to finish generating.

---

## File Map (4 files)

| File | Purpose | Key details |
|---|---|---|
| `manifest.json` | Extension manifest (MV3) | Permissions: `activeTab`, `scripting`, `storage`. Host permissions for `*.google.com` and `labs.google`. Content script auto-injected on `labs.google/*` and `flow.google.com/*` at `document_idle`, top frame only. |
| `popup.html` | Extension popup UI | 320px wide dark theme. Inputs: Sheet URL, batch pause (seconds). Buttons: Start, Stop. Status area with progress bar. |
| `popup.js` | Popup logic | Fetches Sheet as CSV (no API key), parses Column A (handles quoted commas), validates inputs, persists state to `chrome.storage.local`, sends `START`/`STOP` messages to content script via `chrome.tabs.sendMessage`. Also does `chrome.scripting.executeScript` as fallback injection for tabs opened before extension install. |
| `content.js` | Page automation (injected into Google Flow tabs) | Wrapped in an IIFE (zero top-level declarations) with `window.__flowAutomatorLoaded` guard to prevent double-injection crashes. Finds the prompt input and Generate/Create button using 6 detection strategies. Types prompts using `execCommand("insertText")` as primary method with native setter fallback. Clicks using full pointer/mouse event sequence. Fires prompts in batches of 3 with 2.5s gaps, then pauses for user-configured batch pause. |

---

## Architecture & Data Flow

```
Google Sheet (public CSV export)
        |
        v
   popup.js  ---- fetches CSV, parses Column A ---->  chrome.storage.local
        |                                                     |
        |  chrome.tabs.sendMessage({ type: "START", ... })    |
        v                                                     v
   content.js  <-- reads state from storage on resume --  storage
        |
        |  findInput() -> typeValue() -> sleep(1200) -> findButton() -> click()
        |  (repeat for each prompt, batches of 3)
        v
   Google Flow page DOM
```

### Communication

- **Popup -> Content:** `chrome.tabs.sendMessage` with `{ type: "START" | "STOP" }`
- **Content -> Popup:** `chrome.runtime.sendMessage` with `{ type: "PROGRESS" | "COMPLETED" | "ERROR" | "STOPPED" }`
- **Shared state:** `chrome.storage.local` keys: `isRunning`, `prompts`, `currentIndex`, `totalPrompts`, `completedIndices`, `sheetUrl`, `delaySeconds`

---

## How the Automation Works

1. **Batch model:** Prompts fire in batches of `BATCH_SIZE = 3`.
   - Within a batch: 2.5s gap between each prompt (`BATCH_GAP_MS`).
   - Between batches: user-configured pause (default 30s, min 5s).
   - Google Flow can queue ~3 generations concurrently.

2. **No waiting for generation:** After clicking the submit button, the script
   immediately moves to the next prompt. It does NOT wait for the image to render.

3. **Auto-resume:** If the tab reloads mid-run, `content.js` reads `isRunning`
   from storage on init and resumes from `currentIndex` after a 3-second delay.

---

## How Input & Button Detection Works

### Input field (`findInput()`)
- Tries selectors in order of specificity: `textarea[jsname]`, `textarea[data-initial-value]`,
  `textarea[placeholder]`, `div[contenteditable="true"][role="textbox"]`,
  `div[contenteditable="true"]`, `textarea`.
- For each selector, finds ALL visible matches and picks the one with the
  **largest area** (width x height) — the main prompt area is always biggest.
- Minimum size filter: width >= 20px, height >= 10px.
- If nothing found: logs a debug dump of every textarea/contenteditable/text-input on the page.

### Generate/Create button (`findButton()`)
Seven strategies tried in order:

0. **`arrow_forward` icon text** — Google Flow's submit button contains the `google-symbols`
   icon text `"arrow_forward"` in its `textContent`. This is the most reliable selector:
   it's specific to the generate button, doesn't depend on aria-label or `type=submit`,
   and skips only zero-size elements (not disabled — the button should be enabled after
   Slate state is set). If found, returns immediately without trying other strategies.

1. **aria-label keywords** — Scans all `<button>` and `[role="button"]` elements. Checks
   aria-label for: `generate`, `create image`, `generate image`, `create fx`, `imagine`,
   `create`, `submit`, `send`. Skips disabled and zero-size elements.

2. **Text content keywords** — Checks visible `textContent` for: `generate`, `create image`,
   `generate image`, `create`. On Google Flow, the submit button is a `<button>` containing
   an `<i class="google-symbols">arrow_forward</i>` icon and a visually-hidden
   `<span>Create</span>`. The hidden span's text IS included in `textContent`, so
   `"arrow_forwardCreate"` matches the keyword `"create"` at position 13.

3. **`type="submit"`** — Finds `<button type="submit">` or `<input type="submit">`.

4. **SVG icon near prompt input** — For non-`<button>` submit controls (custom elements
   wrapping SVG icons). Walks up from `findInput()`'s result up to 6 DOM levels, looks for
   `<svg>` elements, walks each SVG up 3 levels to its wrapper, and picks the **rightmost**
   wrapper (size 20-80px) that's to the right of the input's center. Catches arrow-icon
   buttons that are `<div>`, `<span>`, or web components.

5. **Broadened DOM proximity** — Same upward walk from the input, but searches for any
   element matching `button, [role="button"], [tabindex], a, [onclick]`. Picks the
   **rightmost** candidate (16-200px wide) in the input's container. Catches clickable
   elements that lack standard button semantics.

6. **Colored background heuristic** — Scans all `<button>` / `[role="button"]` for any
   with a non-transparent, non-white `backgroundColor` and size >= 28x28px. Catches
   primary action buttons styled with a solid color.

- If nothing found: logs a debug dump of ALL interactive-looking elements (buttons,
  tabindex, links, onclick, SVGs) with their size, position, text, aria-label, and class.

### Setting input value (`typeValue()`)

**CRITICAL ARCHITECTURE NOTE:** The prompt box is a **Slate.js** rich-text editor.
- `innerHTML`, `textContent`, `el.value`, `execCommand('insertText')` — all update the DOM only. Slate's internal state stays empty → "prompt must be provided" on click.
- `execCommand('insertText')` is **deprecated in Chrome 100+** — it no longer fires `beforeinput`, so Slate never sees it.
- Programmatic `ClipboardEvent('paste')` is ignored by Slate (it checks for real user interaction).
- **Only two approaches reliably update Slate state** (see below).

Four methods tried in order:

**Method 1 — Slate fiber (primary, build-dependent):**
- Traverse `el.__reactFiber` up to 50 levels. At each level, scan all `memoizedProps` for any Zustand-style store (`typeof prop.getState === 'function'`) where `store.getState().inputs.textEditor.insertText` is a function.
- Call `state.actions.clearPrompt()`, fire the React `onFocus` handler, then `editor.insertText(value)`.
- Most reliable if found. Will break if Google changes the component tree or store name.

**Method 2 — `beforeinput` events (confirmed working as of March 2026):**
- Slate v0.50+ attaches a **native** `addEventListener('beforeinput')` directly on the editor element — not through React's delegation. Dispatching `InputEvent('beforeinput')` directly bypasses React and reaches Slate's native handler.
- Sequence: `click` → `sleep(100)` → Ctrl+A `keydown` (Slate selects all) → `sleep(50)` → `beforeinput deleteContentBackward` (Slate deletes selection) → `sleep(50)` → `beforeinput insertText data=value` (Slate calls `editor.insertText(value)`) → `sleep(150)` → verify `el.textContent`.
- Verified working in production logs.

**Method 3 — `ClipboardEvent('paste')` (fallback, intermittent):**
- Sometimes works, sometimes not. Kept as fallback if beforeinput fails.

**Method 4 — native `textContent`/`el.value` setter (last resort):**
- Sets visible text but NOT Slate state. Prompt will be rejected. Only exists to avoid a complete failure with no visual feedback.

### Clicking the button (`submitPrompt()`)

After typing the value, the script:
1. Waits 300ms (`sleep(300)`) for React/Slate to re-render after insertText.
2. **Re-queries the button** via `findButton()` (React may re-mount it during the sleep).
3. Fires a **full pointer/mouse event sequence**: `pointerdown → mousedown → pointerup → mouseup → click`.
4. Logs which button was clicked (tag, text, disabled state) for debugging.

---

## Google Sheet Reading

- Extracts Sheet ID via regex: `/\/d\/([a-zA-Z0-9-_]+)/`
- Fetches CSV via: `https://docs.google.com/spreadsheets/d/{ID}/export?format=csv`
- **No API key needed** — the sheet must be shared as "Anyone with the link can view"
- CSV parsing handles quoted fields with commas inside them:
  `"A sunset, warm and golden"` -> `A sunset, warm and golden`
- Only reads Column A; other columns are ignored.

---

## Known Issues & Debugging Guide

### CRITICAL: "Prompt must be provided" after typing
**Status: RESOLVED (March 2026).** Three bugs combined:

**Bug 1 — Wrong text approach:** Slate.js editor ignores all DOM-only writes. `execCommand` deprecated in Chrome 100+.
**Fix:** `typeValue()` uses `beforeinput` events (Method 2) which Slate processes via its native event listener → `editor.insertText()`. Also attempts fiber-based `editor.insertText()` first (Method 1).

**Bug 2 — Button selector wrong:** `button[type="submit"]` doesn't exist in DOM.
**Fix:** Strategy 0 in `findButton()`: scan for `textContent.includes('arrow_forward')`.

**Bug 3 — Double parallel run loop:** Auto-resume `setTimeout` called `run()` directly, bypassing the `if (running)` guard. Popup's START message also called `run()` → two loops running simultaneously.
**Fix:** Added `if (!running)` check inside the auto-resume `setTimeout` callback.

### Generate/Create button may not be found
**Status:** The 6 detection strategies cover most cases. Google Flow's submit button is a
`<button>` with a `google-symbols` `arrow_forward` icon and a hidden `<span>Create</span>`.
Strategy 2 (text content) matches it via the hidden "Create" text.
If `findButton()` fails, the console prints a debug dump of all interactive elements:
```
Flow Automator: NO button found. Debug dump of all interactive elements:
  BUTTON 48x48 @(950,700) text='arrow_forward Create' aria='' class='sc-e8425ea6...'
  ...
```
**Fix:** Look at the dump, find the correct element, and add a matching selector or
keyword to the appropriate strategy in `findButton()`.

### Button click not registering
**Status: RESOLVED.** Google Flow uses React with styled-components. A plain `.click()` was
not enough — the framework listens on `pointerdown`/`mousedown`. Fixed by dispatching the
full event sequence: `pointerdown -> mousedown -> pointerup -> mouseup -> click`.

### Delay timer not working / automation too fast
**Status: PARTIALLY RESOLVED.** The user-configured "batch pause" only fires between batches
of 3, NOT between every prompt. Within a batch, prompts are spaced 2.5s apart (hardcoded
`BATCH_GAP_MS`). For <= 3 prompts, the batch pause never fires at all.
Note: `sleep()` uses `setTimeout` which always fires. A previous version used
`requestAnimationFrame` which stalled when the tab was not in focus — this was fixed.

### Button reference goes stale after typing
**Status: RESOLVED.** After `typeValue()` + sleep, React may re-mount the button (new DOM
node). The original reference becomes a detached node — clicking it does nothing. Fixed by
re-querying `findButton()` right before clicking.

### Extension context invalidated
**Cause:** Extension was reloaded/updated while the content script was running.
**Handled by:** `alive()` check (`!!chrome.runtime.id` in try/catch) before every
chrome API call. All storage and messaging goes through `sGet()`, `sSet()`, `msg()`
wrappers that no-op when context is dead.

### Double injection (`Identifier already declared`)
**Cause:** Manifest injects content.js on page load, then popup.js calls
`executeScript` as fallback for pre-existing tabs.
**Handled by:** Entire content.js is an IIFE with zero top-level `let`/`const`/`var`.
`window.__flowAutomatorLoaded` guard skips re-init on second injection.

### Prompts cut off at commas
**Handled by:** `parseCSVColumnA()` in popup.js properly handles quoted CSV fields.
`"A sunset, warm and golden"` is parsed as the full string, not just `"A sunset`.

### Retry logic
- Both `findInput()` and `findButton()` retry up to 10 times, 3 seconds apart (30s total).
- Each retry checks `alive()` first — if extension context is dead, stops immediately.

---

## Permissions Explained

| Permission | Why |
|---|---|
| `activeTab` | Access the active tab to inject/communicate with content script |
| `scripting` | `chrome.scripting.executeScript` fallback injection |
| `storage` | `chrome.storage.local` for persisting state across popup open/close |
| `https://*.google.com/*` | Host permission for Google domains (Sheet CSV fetch + content script) |
| `https://labs.google/*` | Host permission for `labs.google` (not under `*.google.com`) |

---

## Google Flow DOM Reference (as of March 2026)

The submit button on Google ImageFX is:
```html
<button class="sc-e8425ea6-0 ... ewQKQI eaSocK TQXPg">
  <i class="google-symbols" font-size="1.25rem" color="currentColor">arrow_forward</i>
  <span style="position:absolute; clip:rect(0,0,0,0); ...">Create</span>
</button>
```
- The `<i>` renders a right-arrow icon via the `google-symbols` web font.
- The `<span>` contains the accessible label "Create" but is visually hidden.
- `textContent` of the button = `"arrow_forwardCreate"` (icon text + hidden label).
- Class names are styled-components generated hashes — they change on every build.

---

## How to Install

1. Open `chrome://extensions/`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked**
4. Select the `GoogleFlowAutomator` folder
5. Pin the extension to the toolbar

## How to Use

1. Open Google Flow (`labs.google/fx/tools/image-fx` or `flow.google.com`)
2. Click the extension icon
3. Paste a public Google Sheet URL (prompts in Column A)
4. Set batch pause (default 30s — time between groups of 3 prompts)
5. Click **Start Automation**
6. Click **Stop** at any time to halt

## How to Reload After Code Changes

1. Go to `chrome://extensions/`
2. Click the **reload** icon on the extension card
3. **Reload the Google Flow tab** (important — the old content script is stale)

---

## Tech Stack

- **Chrome Extension Manifest V3**
- **Vanilla JavaScript** (no build step, no dependencies)
- **Google Sheets CSV export** (no API key, no OAuth)
- Content script uses `var` (not `let`/`const`) to avoid re-declaration errors
- All async logic uses `.then()` chains (not `async/await`) in content.js for
  maximum compatibility and to avoid issues with the IIFE guard pattern
- Google Flow frontend: **React + styled-components** with `google-symbols` icon font
