// SoapMaster Mobile — phone side. Drafts SOAP and procedure notes with the
// person's own Claude/OpenAI keys (same prompts as the desktop extension) and
// sends the result, encrypted, to a clinic computer through relay.js.

const APP_VERSION = "6";

// GitHub Pages lets browsers cache files for 10 minutes, so after an update the
// phone could run a new page with an old script (or the reverse). If the two
// disagree, reload once, bypassing the cache.
if (window.SM_PAGE_VERSION !== APP_VERSION && !sessionStorage.getItem("sm_reloaded_for_" + APP_VERSION)) {
  sessionStorage.setItem("sm_reloaded_for_" + APP_VERSION, "1");
  caches?.keys?.().then(keys => Promise.all(keys.map(k => caches.delete(k)))).finally(() => location.reload());
  throw new Error("version mismatch, reloading");
}

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const OPENAI_TRANSCRIBE_URL = "https://api.openai.com/v1/audio/transcriptions";
const DEFAULT_MODEL = "claude-opus-5"; // same as SoapMaster desktop v1.21.0
const SEGMENT_MS = 90 * 1000;          // transcribe in ~90 s pieces while recording
const RECORD_MAX_MS = 30 * 60 * 1000;
const TRANSCRIBE_TIMEOUT_MS = 120 * 1000;
const CLAUDE_TIMEOUT_MS = 5 * 60 * 1000;

const LS = {
  anthropic: "sm_key_anthropic",
  openai: "sm_key_openai",
  model: "sm_model",
  code: "sm_pair_code",
  draft: "sm_draft",      // pre-library single draft, migrated once
  cases: "sm_cases",
  current: "sm_current_case",
};
const DONE_KEEP_DAYS = 7;  // cases marked done are deleted from the phone after this

const $ = id => document.getElementById(id);
const SOAP_KEYS = ["history", "physicalExam", "assessment", "plan"];
const DRAFT_FIELDS = ["label", "notes", "v-weight", "v-temp", "v-hr", "v-rr", "v-bcs",
  ...SOAP_KEYS, "proc-notes", "procOut"];

// ── small helpers ─────────────────────────────────────────────────────────────

let toastTimer = null;
function toast(msg, kind = "") {
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast " + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), kind === "error" ? 9000 : 3500);
}

async function busy(btn, label, fn) {
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add("busy");
  btn.textContent = label;
  try { return await fn(); }
  finally { btn.disabled = false; btn.classList.remove("busy"); btn.innerHTML = old; }
}

// ── Case library ──────────────────────────────────────────────────────────────
// Every patient is a case saved on the phone. The editor always shows one case
// (currentId) and every keystroke is saved into it, so moving on to the next
// consult never loses the last one.

let currentId = null;

function loadCases() {
  try { return JSON.parse(localStorage.getItem(LS.cases) || "[]"); } catch { return []; }
}

function storeCases(cases) {
  try {
    localStorage.setItem(LS.cases, JSON.stringify(cases));
  } catch (e) {
    toast("The phone's storage for this app is full. Delete some finished cases in Saved.", "error");
  }
}

function newCaseRecord() {
  const now = Date.now();
  return { id: now.toString(36) + Math.random().toString(36).slice(2, 6), createdAt: now, updatedAt: now,
           sentAt: 0, doneAt: 0, fields: {} };
}

function caseHasContent(c) {
  return Object.entries(c.fields || {}).some(([k, v]) => k !== "label" && String(v || "").trim());
}

function getCase(id) {
  return loadCases().find(c => c.id === id);
}

function updateCase(id, mutate) {
  const cases = loadCases();
  const c = cases.find(x => x.id === id);
  if (!c) return null;
  mutate(c);
  storeCases(cases);
  return c;
}

function saveDraft() {
  if (!currentId) return;
  const fields = {};
  for (const id of DRAFT_FIELDS) fields[id] = $(id).value;
  const cases = loadCases();
  let c = cases.find(x => x.id === currentId);
  if (!c) { c = newCaseRecord(); c.id = currentId; cases.push(c); }
  const changed = DRAFT_FIELDS.some(k => (c.fields[k] || "") !== fields[k]);
  c.fields = fields;
  if (changed) c.updatedAt = Date.now();
  storeCases(cases);
  renderLibraryCount();
}

function showCase(c) {
  currentId = c.id;
  localStorage.setItem(LS.current, c.id);
  for (const id of DRAFT_FIELDS) $(id).value = c.fields?.[id] || "";
  undoSnapshot = null;
  $("btn-undo").classList.add("hidden");
  if (!rec.active && !rec.drafting) $("rec-status").classList.add("hidden");
  $("send-status").textContent = c.sentAt ? `Sent at ${fmtClock(c.sentAt)}` : "";
  $("consent").checked = false;
  if (!rec.active) $("btn-record").disabled = true;
  renderLibraryCount();
}

function startNewCase() {
  const cases = loadCases();
  const cur = cases.find(x => x.id === currentId);
  // Reuse an untouched empty case instead of piling up blanks.
  if (cur && !caseHasContent(cur) && !cur.fields.label) { showCase(cur); return; }
  const c = newCaseRecord();
  cases.push(c);
  storeCases(cases);
  showCase(c);
}

function loadDraft() {
  let cases = loadCases();
  // One-off migration from the single-draft version.
  const old = localStorage.getItem(LS.draft);
  if (old) {
    try {
      const d = JSON.parse(old);
      const c = newCaseRecord();
      c.fields = d;
      if (caseHasContent(c)) { cases.push(c); localStorage.setItem(LS.current, c.id); }
    } catch {}
    localStorage.removeItem(LS.draft);
  }
  // Tidy: drop finished cases after DONE_KEEP_DAYS.
  const cutoff = Date.now() - DONE_KEEP_DAYS * 86400000;
  cases = cases.filter(c => !(c.doneAt && c.doneAt < cutoff));
  storeCases(cases);
  const cur = cases.find(c => c.id === localStorage.getItem(LS.current));
  if (cur) showCase(cur); else startNewCase();
}

// Results from Claude can arrive after the vet has moved on to the next
// patient. Write them to the case that asked for them, wherever it is now.
function writeToCase(caseId, values, what) {
  if (caseId === currentId) {
    for (const [k, v] of Object.entries(values)) $(k).value = v;
    saveDraft();
    return true;
  }
  const c = updateCase(caseId, x => { Object.assign(x.fields, values); x.updatedAt = Date.now(); });
  toast(`${what} for ${c?.fields?.label || "an earlier patient"} is ready in Saved.`);
  renderLibrary();
  return false;
}

function fmtClock(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function vitalsBlock() {
  const v = id => $(id).value.trim();
  const parts = [
    v("v-weight") && `Weight ${v("v-weight")} kg`,
    v("v-temp")   && `T ${v("v-temp")}°C`,
    v("v-hr")     && `HR ${v("v-hr")}`,
    v("v-rr")     && `RR ${v("v-rr")}`,
    v("v-bcs")    && `BCS ${v("v-bcs")}/5`,
  ].filter(Boolean);
  return parts.length ? `\n\nVITALS (measured this consult): ${parts.join(", ")}` : "";
}

function requireKey(which) {
  const k = localStorage.getItem(which === "openai" ? LS.openai : LS.anthropic) || "";
  if (!k) {
    $("settings").classList.remove("hidden");
    window.scrollTo({ top: 0, behavior: "smooth" });
    throw new Error(`add your ${which === "openai" ? "OpenAI" : "Anthropic"} API key in Settings first.`);
  }
  return k;
}

// ── Claude ────────────────────────────────────────────────────────────────────

async function callClaude({ system, userContent, maxTokens }) {
  const apiKey = requireKey("anthropic");
  const model = localStorage.getItem(LS.model) || DEFAULT_MODEL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLAUDE_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(ANTHROPIC_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: userContent }] }),
    });
  } catch (e) {
    if (e.name === "AbortError") throw new Error("Claude took too long to answer. Try again.");
    throw new Error("couldn't reach Claude. Check the phone's internet connection.");
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Claude API error ${response.status}`);
  }
  const data = await response.json();
  if (data.stop_reason === "max_tokens") {
    throw new Error("the response was cut off at the token limit, so nothing was written. Try again or shorten the input.");
  }
  return data.content?.find(b => b.type === "text")?.text || "";
}

async function callClaudeForJson(opts) {
  const text = await callClaude(opts);
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no JSON found in Claude's reply");
  return JSON.parse(m[0]);
}

// ── SOAP fields, with one-step undo ───────────────────────────────────────────

let undoSnapshot = null;

function currentSoap() {
  const o = {};
  for (const k of SOAP_KEYS) o[k] = $(k).value;
  return o;
}

function applySoap(parsed, caseId = currentId) {
  const values = {};
  for (const k of SOAP_KEYS) if (typeof parsed[k] === "string") values[k] = parsed[k];
  if (caseId === currentId) {
    const hasExisting = SOAP_KEYS.some(k => $(k).value.trim());
    undoSnapshot = hasExisting ? currentSoap() : null;
    $("btn-undo").classList.toggle("hidden", !undoSnapshot);
  }
  return writeToCase(caseId, values, "The SOAP note");
}

$("btn-undo").addEventListener("click", () => {
  if (!undoSnapshot) return;
  for (const k of SOAP_KEYS) $(k).value = undoSnapshot[k];
  undoSnapshot = null;
  $("btn-undo").classList.add("hidden");
  saveDraft();
  toast("Restored the previous SOAP note.");
});

$("btn-distill").addEventListener("click", (e) => busy(e.currentTarget, "Drafting…", async () => {
  const caseId = currentId;
  const notes = $("notes").value.trim();
  if (!notes) { toast("Type or dictate some notes first.", "error"); return; }
  try {
    const parsed = await callClaudeForJson({
      system: DISTILL_PROMPT,
      userContent: `Please distil and structure these veterinary consultation notes into a SOAP record:\n\n${notes}${vitalsBlock()}`,
      maxTokens: 12000,
    });
    if (applySoap(parsed, caseId)) toast("SOAP drafted. Check it, then Send to computer.");
  } catch (err) { toast("Couldn't draft: " + err.message, "error"); }
}));

$("btn-parse").addEventListener("click", (e) => busy(e.currentTarget, "Sorting…", async () => {
  const caseId = currentId;
  const notes = $("notes").value.trim();
  if (!notes) { toast("Type or dictate some notes first.", "error"); return; }
  try {
    const parsed = await callClaudeForJson({
      system: PARSE_PROMPT,
      userContent: `Please parse and categorize these veterinary consultation notes:\n\n${notes}${vitalsBlock()}`,
      maxTokens: 8000,
    });
    if (applySoap(parsed, caseId)) toast("Notes sorted into sections.");
  } catch (err) { toast("Couldn't sort: " + err.message, "error"); }
}));

$("btn-expand").addEventListener("click", (e) => busy(e.currentTarget, "Expanding…", async () => {
  const caseId = currentId;
  const n = currentSoap();
  const content = [
    n.history && `HISTORY:\n${n.history}`,
    n.physicalExam && `PHYSICAL EXAM:\n${n.physicalExam}`,
    n.assessment && `ASSESSMENT:\n${n.assessment}`,
    n.plan && `PLAN:\n${n.plan}`,
  ].filter(Boolean).join("\n\n");
  if (!content) { toast("Draft a SOAP note first.", "error"); return; }
  try {
    const parsed = await callClaudeForJson({
      system: EXPAND_PROMPT,
      userContent: `Please develop this SOAP record into a fuller, referral-grade version:\n\n${content}${vitalsBlock()}`,
      maxTokens: 16000,
    });
    if (applySoap(parsed, caseId)) toast("Expanded. Undo is at the top of the note.");
  } catch (err) { toast("Couldn't expand: " + err.message, "error"); }
}));

$("btn-proc").addEventListener("click", (e) => busy(e.currentTarget, "Writing…", async () => {
  const caseId = currentId;
  const notes = $("proc-notes").value.trim();
  if (!notes) { toast("Add procedure notes first.", "error"); return; }
  try {
    const text = await callClaude({
      system: PROCEDURE_PROMPT,
      userContent: `Please write up this veterinary procedure from the following shorthand notes:\n\n${notes}`,
      maxTokens: 12000,
    });
    if (writeToCase(caseId, { procOut: text.trim() }, "The procedure note")) toast("Procedure note written.");
  } catch (err) { toast("Couldn't write it: " + err.message, "error"); }
}));

// ── Consult recording (segmented Whisper transcription) ───────────────────────

const rec = {
  stream: null, recorder: null, active: false, paused: false,
  startedAt: 0, pausedMs: 0, pauseStart: 0,
  jobs: [], errors: 0, firstError: "", pendingStops: 0, finishing: false,
  segTimer: null, tickTimer: null, capTimer: null, wakeLock: null,
};

function recordedMs() {
  const pausedNow = rec.paused ? Date.now() - rec.pauseStart : 0;
  return Date.now() - rec.startedAt - rec.pausedMs - pausedNow;
}

function fmt(ms) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function setRecStatus(text, done = false) {
  const el = $("rec-status");
  el.textContent = text;
  el.classList.remove("hidden");
  el.classList.toggle("done", done);
}

function pickMime() {
  const c = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  return c.find(t => window.MediaRecorder?.isTypeSupported?.(t)) || "";
}

async function transcribe(blob, offsetSec) {
  const key = requireKey("openai");
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
    try {
      const form = new FormData();
      const ext = blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm";
      form.append("file", blob, `consult.${ext}`);
      form.append("model", "whisper-1");
      form.append("language", "en");
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "segment");
      const res = await fetch(OPENAI_TRANSCRIBE_URL, {
        method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form, signal: controller.signal,
      });
      if (!res.ok) {
        const raw = await res.text().catch(() => "");
        let detail = ""; try { detail = JSON.parse(raw)?.error?.message || ""; } catch { detail = raw.slice(0, 150); }
        const err = new Error(`HTTP ${res.status}${detail ? " — " + detail : ""}`);
        if (!/HTTP (408|429|5\d\d)/.test(err.message)) throw Object.assign(err, { final: true });
        throw err;
      }
      const data = await res.json();
      return (data.segments || []).map(s => ({ ...s, start: s.start + offsetSec, end: s.end + offsetSec }));
    } catch (e) {
      lastErr = e;
      if (e.final || attempt === 2) break;
    } finally {
      clearTimeout(timer);
    }
  }
  if (lastErr?.name === "AbortError") throw new Error("OpenAI didn't respond in time");
  if (lastErr?.name === "TypeError") throw new Error("couldn't reach OpenAI");
  throw lastErr;
}

function beginSegment() {
  const offsetSec = recordedMs() / 1000;
  const jobs = rec.jobs;
  const mime = pickMime();
  const r = mime ? new MediaRecorder(rec.stream, { mimeType: mime }) : new MediaRecorder(rec.stream);
  const chunks = [];
  r.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  r.onstop = () => {
    rec.pendingStops = Math.max(0, rec.pendingStops - 1);
    const blob = new Blob(chunks, { type: r.mimeType || "audio/webm" });
    if (blob.size > 2000) {
      jobs.push(transcribe(blob, offsetSec).catch(err => {
        rec.errors += 1;
        if (!rec.firstError) rec.firstError = err.message || String(err);
        return [];
      }));
    }
    maybeFinish();
  };
  rec.recorder = r;
  r.start();
}

function stopSegment() {
  if (rec.recorder && rec.recorder.state !== "inactive") {
    rec.pendingStops += 1;
    rec.recorder.stop();
  }
  rec.recorder = null;
}

function rotate() {
  if (!rec.active || rec.paused) return;
  stopSegment();
  try { beginSegment(); } catch (e) { toast("Recording stopped: " + e.message, "error"); stopRecording(); }
}

async function keepAwake() {
  try { rec.wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && rec.active) keepAwake();
  if (document.visibilityState === "hidden" && rec.active) {
    // Android may suspend a backgrounded page; warn when we come back.
    rec.wentHidden = true;
  }
});

async function startRecording() {
  if (rec.drafting) { toast("The last consult is still being drafted. Give it a few seconds.", "error"); return; }
  try { requireKey("openai"); requireKey("anthropic"); }
  catch (e) { toast(e.message, "error"); return; }
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    toast(e.name === "NotAllowedError" ? "Microphone permission denied. Allow it in Chrome's site settings." : "Microphone error: " + e.message, "error");
    return;
  }
  Object.assign(rec, { caseId: currentId, jobs: [], errors: 0, firstError: "", pendingStops: 0, finishing: false,
    paused: false, pausedMs: 0, pauseStart: 0, startedAt: Date.now(), wentHidden: false });
  beginSegment();
  rec.active = true;
  keepAwake();
  $("btn-record").textContent = "■ Finish & draft";
  $("btn-record").classList.add("active");
  $("btn-pause").classList.remove("hidden");
  $("btn-pause").textContent = "Pause";
  rec.segTimer = setInterval(rotate, SEGMENT_MS);
  rec.tickTimer = setInterval(() => setRecStatus(`${rec.paused ? "Paused" : "● Recording"} ${fmt(recordedMs())}`), 1000);
  rec.capTimer = setInterval(() => { if (recordedMs() > RECORD_MAX_MS) { toast("Reached 30 minutes, finishing."); stopRecording(); } }, 5000);
  setRecStatus("● Recording 0:00");
}

function pauseToggle() {
  if (!rec.active) return;
  if (!rec.paused) {
    stopSegment();
    rec.paused = true;
    rec.pauseStart = Date.now();
    $("btn-pause").textContent = "Resume";
  } else {
    rec.pausedMs += Date.now() - rec.pauseStart;
    rec.paused = false;
    beginSegment();
    $("btn-pause").textContent = "Pause";
  }
}

function stopRecording() {
  if (!rec.active) return;
  rec.active = false;
  clearInterval(rec.segTimer); clearInterval(rec.tickTimer); clearInterval(rec.capTimer);
  if (rec.paused) { rec.pausedMs += Date.now() - rec.pauseStart; rec.paused = false; }
  stopSegment();
  rec.finishing = true;
  rec.drafting = true;
  // Capture what the vet typed for this patient now; they may move on to the
  // next patient while this one is transcribed and drafted.
  rec.typedNotes = rec.caseId === currentId ? $("notes").value.trim() : (getCase(rec.caseId)?.fields?.notes || "").trim();
  rec.vitals = rec.caseId === currentId ? vitalsBlock() : "";
  rec.stream?.getTracks().forEach(t => t.stop());
  rec.stream = null;
  try { rec.wakeLock?.release(); } catch {}
  $("btn-record").textContent = "● Start recording";
  $("btn-record").classList.remove("active");
  $("btn-pause").classList.add("hidden");
  setRecStatus("Transcribing… You can start the next patient; this one keeps drafting and saves itself.");
  $("btn-record").disabled = true;
  maybeFinish();
}

async function maybeFinish() {
  if (!rec.finishing || rec.pendingStops > 0) return;
  rec.finishing = false;
  try {
    const parts = await Promise.all(rec.jobs);
    const segments = parts.flat().sort((a, b) => a.start - b.start);
    if (!segments.length) {
      setRecStatus(rec.firstError ? `Transcription failed: ${rec.firstError}` : "No speech was picked up. Nothing was drafted.");
      return;
    }
    const transcript = segments.map(s => {
      const mm = String(Math.floor(s.start / 60)).padStart(2, "0");
      const ss = String(Math.floor(s.start % 60)).padStart(2, "0");
      return `[${mm}:${ss}] ${s.text.trim()}`;
    }).join("\n");
    const typed = rec.typedNotes;
    const typedBlock = typed ? `\n\nVET'S OWN TYPED NOTES (written by the vet during this consult):\n${typed}` : "";
    setRecStatus(`Transcribed${rec.errors ? ` (${rec.errors} piece(s) failed)` : ""}. Drafting SOAP…`);
    const parsed = await callClaudeForJson({
      system: CONSULT_PARSE_PROMPT,
      userContent: `Please analyze this consult transcript and extract a SOAP note:\n\n${transcript}${typedBlock}${rec.vitals}`,
      maxTokens: 10000,
    });
    applySoap(parsed, rec.caseId);
    const warn = [
      rec.errors && `${rec.errors} audio piece(s) couldn't be transcribed (${rec.firstError}), so parts of the consult may be missing.`,
      rec.wentHidden && "The app went into the background while recording; Android may have paused the mic.",
    ].filter(Boolean).join(" ");
    setRecStatus(warn ? "SOAP drafted. " + warn : "SOAP drafted from the consult. Check it before sending.", !warn);
  } catch (err) {
    setRecStatus("Couldn't draft from the recording: " + err.message);
  } finally {
    rec.drafting = false;
    $("btn-record").disabled = !$("consent").checked;
    rec.jobs = [];
  }
}

$("consent").addEventListener("change", () => { if (!rec.active) $("btn-record").disabled = !$("consent").checked; });
$("btn-record").addEventListener("click", () => rec.active ? stopRecording() : startRecording());
$("btn-pause").addEventListener("click", pauseToggle);

// ── Pairing and sending ───────────────────────────────────────────────────────

function pairCode() {
  let c = SMRelay.normaliseCode(localStorage.getItem(LS.code));
  if (!c) { c = SMRelay.newCode(); localStorage.setItem(LS.code, c); }
  return c;
}

function renderPair() {
  $("pair-code").textContent = SMRelay.prettyCode(pairCode());
  const url = new URL("../", location.href);
  $("pickup-url").textContent = (url.host + url.pathname).replace(/\/$/, "");
}

$("btn-new-code").addEventListener("click", () => {
  if (!confirm("Make a new code? Computers using the old code will stop getting your notes.")) return;
  localStorage.setItem(LS.code, SMRelay.newCode());
  renderPair();
});

$("btn-send").addEventListener("click", (e) => busy(e.currentTarget, "Sending…", async () => {
  const soap = currentSoap();
  const procedure = $("procOut").value.trim();
  if (!SOAP_KEYS.some(k => soap[k].trim()) && !procedure) {
    toast("Nothing to send yet. Draft a note first.", "error");
    return;
  }
  const note = { label: $("label").value.trim(), soap, procedure, sentAt: Date.now() };
  const caseId = currentId;
  try {
    await SMRelay.send(pairCode(), note);
    updateCase(caseId, c => { c.sentAt = Date.now(); });
    renderLibraryCount();
    const t = fmtClock(Date.now());
    $("send-status").textContent = `Sent at ${t} to code ${SMRelay.prettyCode(pairCode())}`;
    toast("Sent. On the computer, check the code at the top of the page matches " + SMRelay.prettyCode(pairCode()) + ".");
  } catch (err) {
    $("send-status").textContent = "Not sent: " + err.message;
    toast("Couldn't send: " + err.message, "error");
  }
}));

// ── Copy on the phone ─────────────────────────────────────────────────────────

document.querySelectorAll("button.copy").forEach(btn => btn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($(btn.dataset.copy).value);
    btn.textContent = "Copied";
  } catch { btn.textContent = "Failed"; }
  setTimeout(() => { btn.textContent = "Copy"; }, 1800);
}));

// ── New patient, tabs, settings ───────────────────────────────────────────────

$("btn-new-patient").addEventListener("click", () => {
  if (rec.active) { toast("Finish the recording first.", "error"); return; }
  saveDraft();
  const had = caseHasContent(getCase(currentId) || {});
  startNewCase();
  switchTab("soap");
  if (had) toast("Saved. Find it again under Saved.");
  $("label").focus();
});

function switchTab(name) {
  document.querySelectorAll(".tabs button").forEach(x => x.classList.toggle("active", x.dataset.tab === name));
  $("tab-soap").classList.toggle("hidden", name !== "soap");
  $("tab-proc").classList.toggle("hidden", name !== "proc");
  $("tab-lib").classList.toggle("hidden", name !== "lib");
  document.querySelector(".patient").classList.toggle("hidden", name === "lib");
  $("btn-send").parentElement.classList.toggle("hidden", name === "lib");
  if (name === "lib") renderLibrary();
}

document.querySelectorAll(".tabs button").forEach(b => b.addEventListener("click", () => switchTab(b.dataset.tab)));

// ── Saved list ────────────────────────────────────────────────────────────────

function renderLibraryCount() {
  const open = loadCases().filter(c => caseHasContent(c) && !c.doneAt).length;
  $("lib-count").textContent = open ? ` (${open})` : "";
}

function caseNote(c) {
  const f = c.fields || {};
  return {
    label: f.label || "",
    soap: { history: f.history || "", physicalExam: f.physicalExam || "", assessment: f.assessment || "", plan: f.plan || "" },
    procedure: (f.procOut || "").trim(),
    sentAt: Date.now(),
  };
}

function noteHasOutput(c) {
  const n = caseNote(c);
  return SOAP_KEYS.some(k => n.soap[k].trim()) || n.procedure;
}

function renderLibrary() {
  const list = $("lib-list");
  list.textContent = "";
  const cases = loadCases().filter(caseHasContent).sort((a, b) => b.createdAt - a.createdAt);
  $("lib-empty").classList.toggle("hidden", cases.length > 0);
  const unsent = cases.filter(c => !c.doneAt && !c.sentAt && noteHasOutput(c));
  $("btn-send-unsent").textContent = `Send all unsent to computer (${unsent.length})`;
  $("btn-send-unsent").disabled = unsent.length === 0;

  let lastDay = "";
  for (const c of cases) {
    const day = new Date(c.createdAt).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
    if (day !== lastDay) {
      const h = document.createElement("div");
      h.className = "lib-day"; h.textContent = day;
      list.append(h); lastDay = day;
    }
    const item = document.createElement("div");
    item.className = "lib-item" + (c.doneAt ? " done" : "") + (c.id === currentId ? " current" : "");
    const main = document.createElement("div");
    main.className = "lib-main";
    const name = document.createElement("div");
    name.className = "lib-name";
    name.textContent = c.fields.label || "Unnamed patient";
    const meta = document.createElement("div");
    meta.className = "lib-meta";
    const state = c.doneAt ? "✓ Done in ezyVet"
      : c.sentAt ? `Sent ${fmtClock(c.sentAt)}`
      : noteHasOutput(c) ? "Not sent yet" : "Notes only, no SOAP drafted";
    const bits = [fmtClock(c.createdAt), state];
    if (c.id === currentId) bits.push("open now");
    if (rec.drafting && rec.caseId === c.id) bits.push("drafting…");
    meta.textContent = bits.join(" · ");
    const preview = document.createElement("div");
    preview.className = "lib-preview";
    preview.textContent = (c.fields.history || c.fields.notes || c.fields.procOut || "").split("\n")[0].slice(0, 90);
    main.append(name, meta, preview);
    main.addEventListener("click", () => {
      if (rec.active && c.id !== currentId) { toast("Finish the recording first.", "error"); return; }
      saveDraft();
      showCase(c);
      switchTab(c.fields.procOut && !c.fields.history ? "proc" : "soap");
      window.scrollTo({ top: 0 });
    });

    const actions = document.createElement("div");
    actions.className = "lib-actions";
    const send = document.createElement("button");
    send.className = "small";
    send.textContent = "Send";
    send.disabled = !noteHasOutput(c);
    send.addEventListener("click", () => busy(send, "…", async () => {
      try {
        await SMRelay.send(pairCode(), caseNote(c));
        updateCase(c.id, x => { x.sentAt = Date.now(); });
        toast(`Sent ${c.fields.label || "patient"} to the computer.`);
        renderLibrary();
      } catch (err) { toast("Couldn't send: " + err.message, "error"); }
    }));
    const done = document.createElement("button");
    done.className = "small";
    done.textContent = c.doneAt ? "Undo done" : "Done";
    done.addEventListener("click", () => {
      updateCase(c.id, x => { x.doneAt = x.doneAt ? 0 : Date.now(); });
      renderLibrary(); renderLibraryCount();
    });
    const del = document.createElement("button");
    del.className = "small danger";
    del.textContent = "Delete";
    del.addEventListener("click", () => {
      if (rec.drafting && rec.caseId === c.id) { toast("Still drafting this one.", "error"); return; }
      if (!confirm(`Delete ${c.fields.label || "this patient"} from the phone? This can't be undone.`)) return;
      storeCases(loadCases().filter(x => x.id !== c.id));
      if (c.id === currentId) startNewCase();
      renderLibrary(); renderLibraryCount();
    });
    actions.append(send, done, del);
    item.append(main, actions);
    list.append(item);
  }
}

$("btn-send-unsent").addEventListener("click", (e) => busy(e.currentTarget, "Sending…", async () => {
  saveDraft();
  const unsent = loadCases().filter(c => caseHasContent(c) && !c.doneAt && !c.sentAt && noteHasOutput(c))
    .sort((a, b) => a.createdAt - b.createdAt);
  let sent = 0;
  for (const c of unsent) {
    try {
      await SMRelay.send(pairCode(), caseNote(c));
      updateCase(c.id, x => { x.sentAt = Date.now(); });
      sent++;
    } catch (err) {
      toast(`Sent ${sent} of ${unsent.length}. Stopped: ${err.message}`, "error");
      renderLibrary();
      return;
    }
  }
  toast(`Sent ${sent} patient${sent === 1 ? "" : "s"} to the computer.`);
  renderLibrary();
}));

$("btn-clear-done").addEventListener("click", () => {
  const done = loadCases().filter(c => c.doneAt);
  if (!done.length) { toast("Nothing is marked done yet."); return; }
  if (!confirm(`Delete ${done.length} case(s) marked done from the phone?`)) return;
  storeCases(loadCases().filter(c => !c.doneAt));
  if (!getCase(currentId)) startNewCase();
  renderLibrary(); renderLibraryCount();
});

$("btn-settings").addEventListener("click", () => $("settings").classList.toggle("hidden"));

function fillSettings() {
  $("key-anthropic").value = localStorage.getItem(LS.anthropic) || "";
  $("key-openai").value = localStorage.getItem(LS.openai) || "";
  $("model").value = localStorage.getItem(LS.model) || DEFAULT_MODEL;
}

$("btn-save-settings").addEventListener("click", () => {
  localStorage.setItem(LS.anthropic, $("key-anthropic").value.trim());
  localStorage.setItem(LS.openai, $("key-openai").value.trim());
  localStorage.setItem(LS.model, $("model").value.trim() || DEFAULT_MODEL);
  toast("Settings saved on this phone.");
});

$("btn-test").addEventListener("click", (e) => busy(e.currentTarget, "Testing…", async () => {
  $("btn-save-settings").click();
  const out = [];
  try {
    await callClaude({ system: "Reply with OK.", userContent: "Ping", maxTokens: 2000 });
    out.push("Claude: OK");
  } catch (err) { out.push("Claude: " + err.message); }
  try {
    const key = requireKey("openai");
    const res = await fetch("https://api.openai.com/v1/models/whisper-1", { headers: { Authorization: `Bearer ${key}` } });
    out.push(res.ok ? "OpenAI: OK" : `OpenAI: HTTP ${res.status}`);
  } catch (err) { out.push("OpenAI: " + err.message); }
  $("test-result").textContent = out.join(" · ");
}));

// ── start ─────────────────────────────────────────────────────────────────────

$("app-version").textContent = APP_VERSION;
loadDraft();
fillSettings();
renderPair();
DRAFT_FIELDS.forEach(id => $(id).addEventListener("input", saveDraft));
if (!localStorage.getItem(LS.anthropic)) $("settings").classList.remove("hidden");
if (!window.MediaRecorder) {
  $("btn-record").textContent = "Recording not supported here";
}

// ── Install as a home-screen app ──────────────────────────────────────────────

const isInstalled = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
let installEvent = null;
if (!isInstalled) {
  $("install-card").classList.remove("hidden");
  $("install-text").innerHTML = "Then it opens from its own icon, full screen. In Chrome tap <b>⋮</b> (top right) then <b>Install app</b> or <b>Add to Home screen</b>.";
}
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installEvent = e;
  $("install-card").classList.remove("hidden");
  $("btn-install").classList.remove("hidden");
  $("install-text").textContent = "Then it opens from its own icon, full screen, like any other app.";
});
$("btn-install").addEventListener("click", async () => {
  if (!installEvent) return;
  installEvent.prompt();
  const { outcome } = await installEvent.userChoice;
  installEvent = null;
  $("btn-install").classList.add("hidden");
  if (outcome === "accepted") $("install-card").classList.add("hidden");
});
window.addEventListener("appinstalled", () => {
  $("install-card").classList.add("hidden");
  toast("Installed. Open SoapMaster from its home-screen icon from now on.");
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js?v=6").catch(() => {});
}
