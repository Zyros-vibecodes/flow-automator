// popup.js — UI logic for Google Flow Automator
"use strict";

var sheetUrlInput  = document.getElementById("sheetUrl");
var delayInput     = document.getElementById("delaySeconds");
var startBtn       = document.getElementById("startBtn");
var stopBtn        = document.getElementById("stopBtn");
var statusText     = document.getElementById("statusText");
var progressBadge  = document.getElementById("progressBadge");
var progressFill   = document.getElementById("progressFill");
var errorMsg       = document.getElementById("errorMsg");

// ── Helpers ───────────────────────────────────────────────────────────────

function extractSheetId(url) {
  var m = url.match(/\/d\/([a-zA-Z0-9-_]+)/);
  return m ? m[1] : null;
}

/**
 * Parse Column A from a CSV row, handling quoted fields that contain commas.
 * e.g. "A beautiful sunset, warm and golden",Done → "A beautiful sunset, warm and golden"
 */
function parseCSVColumnA(row) {
  if (!row) return "";
  row = row.trim();
  if (!row) return "";

  if (row.charAt(0) === '"') {
    var i = 1, val = "";
    while (i < row.length) {
      if (row[i] === '"' && row[i + 1] === '"') { val += '"'; i += 2; }
      else if (row[i] === '"') { break; }
      else { val += row[i]; i++; }
    }
    return val.trim();
  }

  var comma = row.indexOf(",");
  return (comma === -1 ? row : row.slice(0, comma)).trim();
}

async function fetchPrompts(sheetId) {
  var url = "https://docs.google.com/spreadsheets/d/" + sheetId + "/export?format=csv";
  var resp = await fetch(url);
  if (!resp.ok) throw new Error("Sheet fetch failed: " + resp.status);
  var text = await resp.text();
  return text.split(/\r?\n/).map(parseCSVColumnA).filter(function (c) { return c.length > 0; });
}

function setStatus(message, current, total) {
  statusText.textContent = message;
  if (current != null && total != null) {
    progressBadge.textContent = current + "/" + total;
    progressFill.style.width = (total > 0 ? Math.round(current / total * 100) : 0) + "%";
  } else {
    progressBadge.textContent = "\u2014";
    progressFill.style.width = "0%";
  }
}

function setError(m) { errorMsg.textContent = m; }
function clearError() { errorMsg.textContent = ""; }

function setRunningUI(on) {
  startBtn.style.display = on ? "none" : "block";
  stopBtn.style.display  = on ? "block" : "none";
  sheetUrlInput.disabled = on;
  delayInput.disabled    = on;
}

// ── Restore state on popup open ───────────────────────────────────────────
chrome.storage.local.get(
  ["sheetUrl", "delaySeconds", "isRunning", "currentIndex", "totalPrompts", "completedIndices"],
  function (d) {
    if (d.sheetUrl) sheetUrlInput.value = d.sheetUrl;
    if (d.delaySeconds) delayInput.value = d.delaySeconds;
    if (d.isRunning) {
      setRunningUI(true);
      var done = (d.completedIndices || []).length;
      setStatus("Running prompt " + ((d.currentIndex || 0) + 1) + " of " + (d.totalPrompts || "?") + "\u2026",
        done, d.totalPrompts || null);
    }
  }
);

// ── Progress messages from content script ─────────────────────────────────
chrome.runtime.onMessage.addListener(function (m) {
  if (m.type === "PROGRESS") {
    setStatus("Submitting prompt " + (m.index + 1) + " of " + m.total + "\u2026",
      m.completedIndices.length, m.total);
    clearError();
  }
  if (m.type === "COMPLETED") {
    setStatus("All " + m.total + " prompts submitted!", m.total, m.total);
    setRunningUI(false);
  }
  if (m.type === "ERROR") { setError(m.error); }
  if (m.type === "STOPPED") { setStatus("Stopped."); setRunningUI(false); }
});

// ── Start ─────────────────────────────────────────────────────────────────
startBtn.addEventListener("click", async function () {
  clearError();

  var rawUrl = sheetUrlInput.value.trim();
  var delay  = parseInt(delayInput.value, 10);

  if (!rawUrl) { setError("Paste your Google Sheet URL."); return; }
  var sheetId = extractSheetId(rawUrl);
  if (!sheetId) { setError("Can't find a Sheet ID in that URL."); return; }
  if (isNaN(delay) || delay < 5) { setError("Batch pause must be at least 5 seconds."); return; }

  setStatus("Fetching prompts\u2026");

  var prompts;
  try { prompts = await fetchPrompts(sheetId); }
  catch (e) { setError("Sheet error: " + e.message); setStatus("Idle"); return; }

  if (!prompts.length) { setError("No prompts found in Column A."); setStatus("Idle"); return; }

  await chrome.storage.local.set({
    sheetUrl: rawUrl, delaySeconds: delay, prompts: prompts,
    currentIndex: 0, totalPrompts: prompts.length,
    isRunning: true, completedIndices: []
  });

  setStatus("Loaded " + prompts.length + " prompts. Starting\u2026", 0, prompts.length);
  setRunningUI(true);

  var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  var tab = tabs[0];
  if (!tab) { setError("No active tab."); setRunningUI(false); return; }

  var tabUrl = tab.url || "";
  if (tabUrl.indexOf("labs.google") === -1 && tabUrl.indexOf("flow.google.com") === -1) {
    setError("Open Google Flow first (labs.google or flow.google.com).");
    setRunningUI(false);
    await chrome.storage.local.set({ isRunning: false });
    return;
  }

  // Inject content script if it hasn't loaded yet (e.g. tab was open before install).
  // The IIFE guard in content.js makes re-injection safe — it just returns immediately.
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
  } catch (e) {
    console.log("executeScript note:", e.message);
  }

  // Wait for content script to initialise if just injected (500ms is safer than 300ms)
  await new Promise(function (r) { setTimeout(r, 500); });

  var response;
  try {
    response = await chrome.tabs.sendMessage(tab.id, {
      type: "START", prompts: prompts, delay: delay, startIndex: 0
    });
  } catch (e) {
    setError("Could not reach the page. Try reloading the Google Flow tab.");
    setRunningUI(false);
    await chrome.storage.local.set({ isRunning: false });
    return;
  }

  if (response && !response.ok) {
    setError("Already running — stop it first or reload the Google Flow tab.");
    setRunningUI(false);
    await chrome.storage.local.set({ isRunning: false });
  }
});

// ── Stop ──────────────────────────────────────────────────────────────────
stopBtn.addEventListener("click", async function () {
  await chrome.storage.local.set({ isRunning: false });
  var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tabs[0]) { chrome.tabs.sendMessage(tabs[0].id, { type: "STOP" }).catch(function () {}); }
  setRunningUI(false);
  setStatus("Stopping\u2026");
});
