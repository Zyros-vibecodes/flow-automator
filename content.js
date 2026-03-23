// Google Flow Automator — content script
// Everything is inside an IIFE so re-injection is safe (zero top-level let/const).
(function () {
  "use strict";

  // ── Guard against double injection ──────────────────────────────────────
  if (window.__flowAutomatorLoaded) {
    console.log("Flow Automator: already loaded, skipping.");
    return;
  }
  window.__flowAutomatorLoaded = true;
  console.log("Flow Automator: content script initialised.");

  // ── State ───────────────────────────────────────────────────────────────
  var running = false;
  var stopped = false;

  var BATCH_SIZE = 3;
  var BATCH_GAP_MS = 2500;

  // ── Helpers ─────────────────────────────────────────────────────────────
  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function alive() {
    try { return !!chrome.runtime && !!chrome.runtime.id; }
    catch (e) { return false; }
  }

  function sGet(keys) {
    if (!alive()) return Promise.resolve({});
    return new Promise(function (r) { chrome.storage.local.get(keys, r); });
  }

  function sSet(obj) {
    if (!alive()) return Promise.resolve();
    return new Promise(function (r) { chrome.storage.local.set(obj, r); });
  }

  function msg(m) {
    if (!alive()) return;
    try { chrome.runtime.sendMessage(m).catch(function () {}); }
    catch (e) { /* context dead */ }
  }

  // ── Find the main prompt input ──────────────────────────────────────────
  function findInput() {
    // Try specific selectors in order, pick the largest visible match
    var selectors = [
      'textarea[jsname]',
      'textarea[data-initial-value]',
      'textarea[placeholder]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      'textarea'
    ];

    for (var s = 0; s < selectors.length; s++) {
      var els = document.querySelectorAll(selectors[s]);
      var best = null;
      var bestArea = 0;
      for (var i = 0; i < els.length; i++) {
        var r = els[i].getBoundingClientRect();
        if (r.width < 20 || r.height < 10) continue;
        var area = r.width * r.height;
        if (area > bestArea) { bestArea = area; best = els[i]; }
      }
      if (best) {
        console.log("Flow Automator: input found via '" + selectors[s] + "' (" +
          Math.round(best.getBoundingClientRect().width) + "x" +
          Math.round(best.getBoundingClientRect().height) + ")");
        return best;
      }
    }

    // Debug dump
    var all = document.querySelectorAll("textarea, [contenteditable], input[type='text']");
    console.warn("Flow Automator: NO input found. " + all.length + " candidates:");
    for (var j = 0; j < Math.min(all.length, 15); j++) {
      var el = all[j];
      var rect = el.getBoundingClientRect();
      console.warn("  [" + j + "] " + el.tagName +
        " placeholder='" + (el.placeholder || "") + "'" +
        " ce=" + el.contentEditable +
        " " + Math.round(rect.width) + "x" + Math.round(rect.height));
    }
    return null;
  }

  // ── Find the Generate / submit button ───────────────────────────────────
  function isDisabled(el) {
    return el.disabled === true ||
      el.getAttribute("aria-disabled") === "true" ||
      el.hasAttribute("disabled");
  }

  function findButton() {
    var i, el, r, txt;

    var allBtns = document.querySelectorAll('button, [role="button"]');

    // 0. arrow_forward icon text — Google Flow's submit button contains the
    //    google-symbols icon text "arrow_forward" in its textContent. This is
    //    the most reliable selector: specific, not fragile like type=submit,
    //    and not blocked by disabled-state checks (button should be enabled once
    //    Slate state has text). Skip zero-size only.
    for (i = 0; i < allBtns.length; i++) {
      el = allBtns[i];
      r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if ((el.textContent || "").indexOf("arrow_forward") !== -1) {
        console.log("Flow Automator: button via arrow_forward icon text");
        return el;
      }
    }

    // 1. aria-label containing key words (skip disabled buttons)
    var ariaWords = ["generate", "create image", "generate image", "create fx", "imagine", "create", "submit", "send"];
    for (i = 0; i < allBtns.length; i++) {
      el = allBtns[i];
      if (isDisabled(el)) continue;
      r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      var ariaLabel = (el.getAttribute("aria-label") || "").toLowerCase();
      for (var a = 0; a < ariaWords.length; a++) {
        if (ariaLabel.indexOf(ariaWords[a]) !== -1) {
          console.log("Flow Automator: button via aria-label '" + ariaLabel + "'");
          return el;
        }
      }
    }

    // 2. Visible text content contains generation-specific words (strict — avoid "Create project" etc.)
    var textWords = ["generate", "create image", "generate image", "create"];
    for (i = 0; i < allBtns.length; i++) {
      el = allBtns[i];
      if (isDisabled(el)) continue;
      r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      txt = (el.textContent || el.innerText || "").replace(/\s+/g, " ").trim().toLowerCase();
      for (var t = 0; t < textWords.length; t++) {
        if (txt.indexOf(textWords[t]) !== -1) {
          console.log("Flow Automator: button via text '" + txt.slice(0, 40) + "'");
          return el;
        }
      }
    }

    // 3. type=submit (skip disabled)
    var submits = document.querySelectorAll('button[type="submit"], input[type="submit"]');
    for (i = 0; i < submits.length; i++) {
      if (isDisabled(submits[i])) continue;
      r = submits[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        console.log("Flow Automator: button via type=submit");
        return submits[i];
      }
    }

    // 4. SVG icon near the prompt input — catches arrow (→) buttons that are NOT <button>
    //    (e.g. <div>, <span>, or custom web components wrapping an SVG arrow icon)
    var promptInput = findInput();
    if (promptInput) {
      var inputRect = promptInput.getBoundingClientRect();
      var node = promptInput.parentNode;
      for (var depth = 0; depth < 6 && node && node !== document.body; depth++) {
        var svgs = node.querySelectorAll("svg");
        var bestSvg = null;
        var bestSvgX = -1;
        for (i = 0; i < svgs.length; i++) {
          // Walk up from the SVG to find its clickable wrapper (up to 3 levels)
          var wrapper = svgs[i];
          for (var up = 0; up < 3; up++) {
            if (wrapper.parentNode && wrapper.parentNode !== node) wrapper = wrapper.parentNode;
            else break;
          }
          r = wrapper.getBoundingClientRect();
          if (r.width < 20 || r.height < 20) continue;
          if (r.width > 80 || r.height > 80) continue; // skip large SVGs (logos etc.)
          // Must be to the right of (or overlapping the right edge of) the input
          if (r.left >= inputRect.left + inputRect.width * 0.5 && r.left > bestSvgX) {
            bestSvgX = r.left;
            bestSvg = wrapper;
          }
        }
        if (bestSvg) {
          console.log("Flow Automator: button via SVG icon near input (depth=" + depth +
            " tag=" + bestSvg.tagName + " " +
            Math.round(bestSvg.getBoundingClientRect().width) + "x" +
            Math.round(bestSvg.getBoundingClientRect().height) + ")");
          return bestSvg;
        }
        node = node.parentNode;
      }
    }

    // 5. Broadened DOM-proximity search — any clickable-looking element near the input
    //    Catches <div>, <a>, <span>, custom elements with tabindex/cursor:pointer
    if (promptInput) {
      var node5 = promptInput.parentNode;
      var inputRect5 = promptInput.getBoundingClientRect();
      for (var d5 = 0; d5 < 6 && node5 && node5 !== document.body; d5++) {
        var candidates = node5.querySelectorAll('button, [role="button"], [tabindex], a, [onclick]');
        var best5 = null;
        var best5X = -1;
        for (i = 0; i < candidates.length; i++) {
          el = candidates[i];
          if (el === promptInput) continue;
          if (isDisabled(el)) continue;
          r = el.getBoundingClientRect();
          if (r.width < 16 || r.height < 16) continue;
          if (r.width > 200) continue; // skip wide elements (navbars etc.)
          // Prefer the rightmost clickable element (the submit arrow is on the right)
          if (r.left >= inputRect5.left + inputRect5.width * 0.3 && r.left > best5X) {
            best5X = r.left;
            best5 = el;
          }
        }
        if (best5) {
          console.log("Flow Automator: button via broadened proximity depth=" + d5 +
            " tag=" + best5.tagName);
          return best5;
        }
        node5 = node5.parentNode;
      }
    }

    // 6. Colored-background heuristic — any visible non-white button sized ≥ 28×28
    for (i = 0; i < allBtns.length; i++) {
      el = allBtns[i];
      if (isDisabled(el)) continue;
      r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      var style = window.getComputedStyle(el);
      var bg = style.backgroundColor;
      if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent" &&
          bg !== "rgb(255, 255, 255)" && bg.indexOf("rgb(") === 0) {
        if (r.width > 28 && r.height > 28) {
          console.log("Flow Automator: button via colored bg '" + bg + "'");
          return el;
        }
      }
    }

    // Debug dump — expanded to show ALL interactive-looking elements, not just buttons
    console.warn("Flow Automator: NO button found. Debug dump of all interactive elements:");
    var everything = document.querySelectorAll('button, [role="button"], [tabindex], a[href], [onclick], svg');
    for (i = 0; i < Math.min(everything.length, 30); i++) {
      el = everything[i];
      r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      txt = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40);
      console.warn("  " + el.tagName +
        " " + Math.round(r.width) + "x" + Math.round(r.height) +
        " @(" + Math.round(r.left) + "," + Math.round(r.top) + ")" +
        " text='" + txt + "'" +
        " aria='" + (el.getAttribute("aria-label") || "") + "'" +
        " class='" + (el.className || "").toString().slice(0, 40) + "'");
    }
    return null;
  }

  // ── Write prompt value into the input ───────────────────────────────────
  // Returns a Promise. Methods tried in order of reliability for Slate.js editors.
  function typeValue(el, value) {

    // ── Method Slate: dynamic fiber search for promptBoxStore ────────────────
    try {
      var fiberKey = Object.keys(el).find(function (k) { return k.indexOf("__reactFiber") === 0; });
      if (fiberKey) {
        var node = el[fiberKey];
        var store = null;
        var foundDepth = -1;
        for (var depth = 0; depth < 50; depth++) {
          if (!node || !node.return) break;
          node = node.return;
          try {
            // Check memoizedProps for any Zustand-style store with inputs.textEditor
            var props = node.memoizedProps;
            if (props) {
              var pkeys = Object.keys(props);
              for (var pi = 0; pi < pkeys.length; pi++) {
                var pv = props[pkeys[pi]];
                if (pv && typeof pv.getState === "function") {
                  try {
                    var st = pv.getState();
                    if (st && st.inputs && st.inputs.textEditor &&
                        typeof st.inputs.textEditor.insertText === "function") {
                      store = pv;
                      foundDepth = depth;
                      break;
                    }
                  } catch (ignore) {}
                }
              }
            }
          } catch (ignore2) {}
          if (store) break;
        }
        if (store) {
          var state = store.getState();
          var editor = state.inputs.textEditor;
          state.actions.clearPrompt();
          var propsKey = Object.keys(el).find(function (k) { return k.indexOf("__reactProps") === 0; });
          el[propsKey].onFocus(new FocusEvent("focus", { bubbles: true }));
          editor.insertText(value);
          console.log("Flow Automator: Slate insertText ✓ depth=" + foundDepth + " val='" + value.slice(0, 50) + "'");
          return Promise.resolve();
        } else {
          console.warn("Flow Automator: Slate store not found in 50 fiber levels — trying beforeinput");
        }
      }
    } catch (e) { console.warn("Flow Automator: Slate fiber failed:", e.message); }

    // ── Method beforeinput: dispatch native beforeinput events directly ───────
    // Slate (v0.50+) attaches a native addEventListener('beforeinput') on the
    // editor element. Dispatching InputEvent('beforeinput') directly reaches
    // that handler and calls editor.insertText() — properly updating Slate state.
    // Unlike execCommand (deprecated, DOM-only) and paste (blocked for scripts),
    // beforeinput events are always processed by Slate's native listener.
    //
    // Sequence:
    //  1. click + focus → Slate establishes its internal selection
    //  2. 100ms sleep → React finishes focus event processing
    //  3. Ctrl+A keydown → Slate's onKeyDown selects all content internally
    //  4. 50ms sleep → selection update processes
    //  5. beforeinput deleteContentBackward → Slate deletes the selection
    //  6. 50ms sleep
    //  7. beforeinput insertText → Slate calls editor.insertText(value)
    //  8. 150ms sleep + verify
    el.click();
    el.focus();
    return sleep(100).then(function () {
      // Ctrl+A: Slate's keydown handler calls Transforms.select(editor, allContent)
      el.dispatchEvent(new KeyboardEvent("keydown", {
        key: "a", code: "KeyA", keyCode: 65,
        ctrlKey: true, bubbles: true, cancelable: true, composed: true
      }));
      return sleep(50).then(function () {
        // Delete the selection — Slate's beforeinput listener: deleteContentBackward
        // with a non-collapsed selection calls editor.deleteFragment()
        el.dispatchEvent(new InputEvent("beforeinput", {
          inputType: "deleteContentBackward",
          bubbles: true, cancelable: true
        }));
        return sleep(50).then(function () {
          // Insert text — Slate's beforeinput listener: editor.insertText(event.data)
          el.dispatchEvent(new InputEvent("beforeinput", {
            inputType: "insertText",
            data: value,
            bubbles: true, cancelable: true
          }));
          return sleep(150).then(function () {
            var got = (el.textContent || el.value || "").trim();
            if (got === value.trim()) {
              console.log("Flow Automator: beforeinput ✓ val='" + got.slice(0, 50) + "'");
              return;
            }
            console.warn("Flow Automator: beforeinput did not land (got='" + got.slice(0, 30) + "') — trying paste");
            // ── Method paste: ClipboardEvent fallback ─────────────────────────
            var dt = new DataTransfer();
            dt.setData("text/plain", value);
            el.dispatchEvent(new ClipboardEvent("paste", {
              clipboardData: dt, bubbles: true, cancelable: true
            }));
            return sleep(200).then(function () {
              var got2 = (el.textContent || el.value || "").trim();
              if (got2 === value.trim()) {
                console.log("Flow Automator: paste ✓ val='" + got2.slice(0, 50) + "'");
                return;
              }
              console.warn("Flow Automator: paste did not land — native setter last resort");
              // Last resort: set textContent directly (visible but Slate state empty)
              if (el.isContentEditable) { el.textContent = value; }
              else { el.value = value; }
              console.warn("Flow Automator: native setter done (Slate state may be empty)");
            });
          });
        });
      });
    });
  }

  // ── Submit a single prompt ──────────────────────────────────────────────
  function submitPrompt(prompt, idx, total) {
    console.log("Flow Automator: [" + (idx + 1) + "/" + total + "] " + prompt.slice(0, 80));

    return retryFind(findInput, "input", 10)
      .then(function (input) {
        return retryFind(findButton, "button", 10).then(function (btn) {
          return { input: input, btn: btn };
        });
      })
      .then(function (els) {
        // typeValue returns a Promise (click + 300ms sleep before execCommand)
        return typeValue(els.input, prompt).then(function () {
          // 300ms: let React/Slate re-render after insertText before clicking.
          // Uses setTimeout (not rAF) so it fires even in backgrounded tabs.
          return sleep(300).then(function () {
            // Re-query the button in case React re-mounted it during the sleep
            var freshBtn = findButton() || els.btn;

            var rect = freshBtn.getBoundingClientRect();
            var cx = Math.round(rect.left + rect.width / 2);
            var cy = Math.round(rect.top + rect.height / 2);
            var evtInit = { bubbles: true, cancelable: true, view: window,
                            clientX: cx, clientY: cy, button: 0 };

            freshBtn.dispatchEvent(new PointerEvent("pointerdown", evtInit));
            freshBtn.dispatchEvent(new MouseEvent("mousedown",    evtInit));
            freshBtn.dispatchEvent(new PointerEvent("pointerup",  evtInit));
            freshBtn.dispatchEvent(new MouseEvent("mouseup",      evtInit));
            freshBtn.click();

            console.log("Flow Automator: clicked [" + (idx + 1) + "/" + total + "]" +
              " tag=" + freshBtn.tagName +
              " text='" + (freshBtn.textContent || "").replace(/\s+/g, " ").trim().slice(0, 25) + "'" +
              " disabled=" + freshBtn.disabled);
          });
        });
      });
  }

  // Retry finding an element up to N times, 3s apart
  function retryFind(finder, label, maxAttempts) {
    return new Promise(function (resolve, reject) {
      var attempt = 0;
      function tryOnce() {
        if (!alive()) { reject(new Error("Extension context lost")); return; }
        var el = finder();
        if (el) { resolve(el); return; }
        attempt++;
        if (attempt >= maxAttempts) {
          reject(new Error(label + " not found after " + maxAttempts + " attempts"));
          return;
        }
        console.log("Flow Automator: " + label + " not found, retry " + attempt + "/" + maxAttempts);
        setTimeout(tryOnce, 3000);
      }
      tryOnce();
    });
  }

  // ── Main automation loop ────────────────────────────────────────────────
  function run(prompts, pauseSec, startIdx) {
    running = true;
    stopped = false;
    var batchPause = Math.max(pauseSec || 5, 5) * 1000;
    var total = prompts.length;

    function next(i) {
      if (!alive()) {
        console.warn("Flow Automator: context dead, stopping.");
        running = false;
        return Promise.resolve();
      }

      return sGet("isRunning").then(function (d) {
        if (!d.isRunning || stopped) {
          console.log("Flow Automator: stopped by user.");
          msg({ type: "STOPPED" });
          running = false;
          return;
        }
        if (i >= total) {
          console.log("Flow Automator: all " + total + " prompts submitted!");
          running = false;
          return sSet({ isRunning: false }).then(function () {
            msg({ type: "COMPLETED", total: total });
          });
        }

        return sSet({ currentIndex: i })
          .then(function () { return sGet("completedIndices"); })
          .then(function (d2) {
            var done = d2.completedIndices || [];
            msg({ type: "PROGRESS", index: i, total: total, completedIndices: done });
            return submitPrompt(prompts[i], i, total)
              .then(function () {
                return sGet("completedIndices").then(function (d3) {
                  var prev = d3.completedIndices || [];
                  prev.push(i);
                  return sSet({ completedIndices: prev });
                });
              })
              .catch(function (err) {
                console.error("Flow Automator: prompt " + (i + 1) + " error:", err.message);
                msg({ type: "ERROR", error: "Prompt " + (i + 1) + ": " + err.message });
              });
          })
          .then(function () {
            if (i + 1 >= total) return next(i + 1);

            var posInBatch = (i - startIdx) % BATCH_SIZE;
            var waitMs = (posInBatch === BATCH_SIZE - 1) ? batchPause : BATCH_GAP_MS;
            var label = (posInBatch === BATCH_SIZE - 1) ? "batch pause" : "next in batch";
            console.log("Flow Automator: " + label + " " + (waitMs / 1000) + "s");
            return sleep(waitMs).then(function () { return next(i + 1); });
          });
      });
    }

    return next(startIdx);
  }

  // ── Message listener ────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (message.type === "START") {
      if (running) {
        sendResponse({ ok: false, reason: "already running" });
        return true;
      }
      sendResponse({ ok: true });
      run(message.prompts, message.delay, message.startIndex || 0);
    }
    if (message.type === "STOP") {
      stopped = true;
      sendResponse({ ok: true });
    }
    return true;
  });

  // ── Auto-resume on page reload ──────────────────────────────────────────
  if (alive()) {
    chrome.storage.local.get(
      ["isRunning", "prompts", "currentIndex", "delaySeconds"],
      function (d) {
        if (d.isRunning && d.prompts && d.prompts.length > 0) {
          console.log("Flow Automator: resuming from prompt " + ((d.currentIndex || 0) + 1));
          setTimeout(function () {
            // Guard: popup may have already sent START and set running=true in the
            // 3-second window. Don't start a second parallel loop.
            if (!running) {
              run(d.prompts, d.delaySeconds || 5, d.currentIndex || 0);
            } else {
              console.log("Flow Automator: auto-resume skipped — already running.");
            }
          }, 3000);
        }
      }
    );
  }

})();
