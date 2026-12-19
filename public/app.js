// @ts-check
// The whole page. Everything the server or the model sent is put on the page
// with textContent / createElement, never as HTML.
import { SseParser, countLabel, errorText, severityClass, suggestKind } from "./lib.js";

const POLL_MS = 2000;
const POLL_MAX_MS = 5.5 * 60 * 1000; // the server calls a run failed after 5 minutes

/** @typedef {{ id: number, role: "user" | "assistant", kind: "evidence" | "question" | "reply", content: string, status: "complete" | "partial" }} Message */
/** @typedef {{ title: string, summary: string, impact: string, keyFacts: string[], severity: string, confidence: string, severityRationale: string, securityCauses: string[], reliabilityCauses: string[], p0: string[], p1: string[], p2: string[], p3: string[], notice?: string, generatedAt: string }} Result */
/** @typedef {{ id: string, status: "running" | "done" | "failed", result?: Result, error?: string }} Run */

/** @param {string} id @returns {HTMLElement} */
function $(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node;
}

/**
 * @param {string} tag
 * @param {string} [cls]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

const log = $("log");
const statusLine = $("status");
const input = /** @type {HTMLTextAreaElement} */ ($("input"));
const sendBtn = /** @type {HTMLButtonElement} */ ($("send"));
const triageBtn = /** @type {HTMLButtonElement} */ ($("triage"));
const resetBtn = /** @type {HTMLButtonElement} */ ($("reset"));
const micBtn = /** @type {HTMLButtonElement} */ ($("mic"));
const countEl = $("count");
const reportEl = $("report");
const kindButtons = {
  evidence: /** @type {HTMLButtonElement} */ ($("kind-evidence")),
  question: /** @type {HTMLButtonElement} */ ($("kind-question")),
};

const state = {
  limits: { messageChars: 8000, maxMessages: 40 },
  /** @type {"evidence" | "question"} */
  kind: "question",
  sending: false,
  starting: false,
  hasEvidence: false,
  /** Bumped to cancel an old poll loop. */
  poll: 0,
  polling: false,
  resetArmed: false,
};

// ---------- small UI helpers ----------

/** @param {string} message @param {boolean} [isError] */
function setStatus(message, isError = false) {
  statusLine.textContent = message;
  statusLine.className = isError ? "status error" : "status";
}

function updateControls() {
  const length = input.value.length;
  const tooLong = length > state.limits.messageChars;
  countEl.textContent = countLabel(length, state.limits.messageChars);
  countEl.className = tooLong ? "count over" : "count";
  sendBtn.disabled = state.sending || !input.value.trim() || tooLong;
  triageBtn.disabled = state.sending || state.starting || state.polling || !state.hasEvidence;
  triageBtn.title = state.hasEvidence ? "" : "Add some evidence first";
  resetBtn.disabled = state.sending;
}

/** @param {"evidence" | "question"} kind */
function setKind(kind) {
  state.kind = kind;
  for (const [name, button] of Object.entries(kindButtons)) {
    button.setAttribute("aria-pressed", String(name === kind));
  }
}

function scrollLog() {
  log.scrollTop = log.scrollHeight;
}

/**
 * @param {"user" | "assistant"} role
 * @param {string} kind
 * @param {string} content
 * @param {string} [status]
 */
function bubble(role, kind, content, status = "complete") {
  const wrap = el("div", `msg ${role}${kind === "evidence" ? " evidence" : ""}`);
  if (role === "user") wrap.append(el("span", "badge", kind === "evidence" ? "Evidence" : "Question"));
  const body = el("div", "body", content);
  wrap.append(body);
  if (status === "partial") wrap.append(el("p", "note", "This reply was cut off."));
  return { wrap, body };
}

/** @param {Message[]} messages */
function renderMessages(messages) {
  log.replaceChildren();
  if (!messages.length) {
    log.append(el("p", "empty", "Nothing here yet. Paste an alert, a log excerpt or a vulnerability report, then ask questions about it."));
  }
  for (const m of messages) log.append(bubble(m.role, m.kind, m.content, m.status).wrap);
  state.hasEvidence = messages.some((m) => m.kind === "evidence");
  scrollLog();
}

// ---------- the report ----------

/** @param {string[]} items @returns {HTMLElement} */
function list(items) {
  const ul = el("ul");
  for (const item of items) ul.append(el("li", "", item));
  return ul;
}

/** @param {string} heading @param {HTMLElement[]} nodes */
function section(heading, ...nodes) {
  const s = el("section", "block");
  s.append(el("h4", "", heading), ...nodes);
  return s;
}

function showWorking() {
  reportEl.replaceChildren();
  const box = el("div", "working");
  box.append(el("span", "spinner"), el("p", "", "Analysing the evidence. This usually takes under a minute."));
  reportEl.append(box);
}

/** @param {string} message */
function renderFailure(message) {
  state.polling = false;
  reportEl.replaceChildren();
  const card = el("article", "card failed");
  card.append(el("h3", "", "The analysis didn't finish"), el("p", "", message));
  const retry = /** @type {HTMLButtonElement} */ (el("button", "", "Try again"));
  retry.type = "button";
  retry.addEventListener("click", () => void runTriage());
  card.append(retry);
  reportEl.append(card);
  updateControls();
}

const PRIORITIES = /** @type {const} */ ([
  ["p0", "P0 · Do now"],
  ["p1", "P1 · Within a day"],
  ["p2", "P2 · This week"],
  ["p3", "P3 · Follow-ups"],
]);

/** @param {Result} r */
function renderReport(r) {
  state.polling = false;
  reportEl.replaceChildren();
  const card = el("article", "card");

  const head = el("div", "card-head");
  head.append(el("span", `sev ${severityClass(r.severity)}`, String(r.severity).toUpperCase()));
  head.append(el("span", "conf", `confidence: ${r.confidence}`));
  card.append(head, el("h3", "title", r.title));

  card.append(section("Summary", el("p", "", r.summary)));
  card.append(section("Impact", el("p", "", r.impact)));
  card.append(section("Key facts", list(r.keyFacts)));
  card.append(section("Why this severity", el("p", "", r.severityRationale)));
  card.append(
    section("Likely security causes", r.securityCauses.length ? list(r.securityCauses) : el("p", "muted", "None suggested by the evidence.")),
  );
  card.append(
    section("Likely reliability causes", r.reliabilityCauses.length ? list(r.reliabilityCauses) : el("p", "muted", "None suggested by the evidence.")),
  );

  const steps = el("section", "block");
  steps.append(el("h4", "", "Remediation checklist"));
  for (const [key, label] of PRIORITIES) {
    const items = r[key];
    if (!items.length) continue;
    const group = el("div", `prio ${key}`);
    group.append(el("h5", "", label), list(items));
    steps.append(group);
  }
  card.append(steps);

  if (r.notice) card.append(el("p", "notice", r.notice));
  const when = new Date(r.generatedAt);
  card.append(
    el(
      "p",
      "muted small",
      `${Number.isNaN(when.getTime()) ? "" : `Generated ${when.toLocaleString()}. `}Hypotheses come only from what you pasted. Verify before acting.`,
    ),
  );
  reportEl.append(card);
  updateControls();
}

/** @param {Run | null | undefined} run */
function applyRun(run) {
  state.poll++; // stop any older poll loop
  if (!run) {
    state.polling = false;
    reportEl.replaceChildren(el("p", "empty", "Run triage to get a summary, severity, likely causes and a prioritised checklist."));
  } else if (run.status === "done" && run.result) {
    renderReport(run.result);
  } else if (run.status === "failed") {
    renderFailure(run.error || "The analysis failed. Try again.");
  } else {
    poll(run.id);
  }
  updateControls();
}

/** @param {string} runId */
function poll(runId) {
  const token = ++state.poll;
  const started = Date.now();
  state.polling = true;
  showWorking();
  updateControls();

  const tick = async () => {
    if (token !== state.poll) return;
    try {
      const { res, data } = await api(`/api/triage/${runId}`);
      if (token !== state.poll) return;
      if (res.status === 404) return renderFailure("That analysis is no longer available. Run it again.");
      if (res.ok && data && data.run) {
        if (data.run.status === "done" && data.run.result) return renderReport(data.run.result);
        if (data.run.status === "failed") return renderFailure(data.run.error || "The analysis failed. Try again.");
      }
    } catch {
      // a network blip: keep trying until the time is up
    }
    if (Date.now() - started > POLL_MAX_MS) return renderFailure("The analysis is taking too long. Try again.");
    setTimeout(tick, POLL_MS);
  };
  void tick();
}

// ---------- talking to the server ----------

/**
 * @param {string} path
 * @param {RequestInit} [init]
 * @returns {Promise<{ res: Response, data: any }>}
 */
async function api(path, init) {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  /** @type {any} */
  let data = null;
  try {
    data = await res.json();
  } catch {
    // not JSON
  }
  return { res, data };
}

/** @param {any} data */
function applyState(data) {
  if (data.limits) state.limits = data.limits;
  renderMessages(data.messages ?? []);
  applyRun(data.run);
}

/** Loads the session, creating one if the browser has none. */
async function loadSession() {
  let { res, data } = await api("/api/session");
  if (res.status === 401) ({ res, data } = await api("/api/session", { method: "POST" }));
  if (!res.ok || !data) throw new Error(String(res.status));
  applyState(data);
}

/** Re-sync with what the server actually saved (after a dropped connection). */
async function refreshState() {
  try {
    const { res, data } = await api("/api/session");
    if (res.ok && data) {
      applyState(data);
      setStatus("");
    } else {
      setStatus(errorText(res.status, data && data.error), true);
    }
  } catch {
    setStatus(errorText(0, null), true);
  }
}

async function send() {
  const text = input.value.trim();
  if (!text || state.sending) return;
  if (text.length > state.limits.messageChars) {
    setStatus(`That message is too long (max ${state.limits.messageChars.toLocaleString("en-US")} characters).`, true);
    return;
  }
  const kind = state.kind;
  const typed = input.value;
  state.sending = true;
  setStatus("");
  const user = bubble("user", kind, text);
  const bot = bubble("assistant", "reply", "…");
  log.querySelector(".empty")?.remove();
  log.append(user.wrap, bot.wrap);
  log.setAttribute("aria-busy", "true");
  input.value = "";
  updateControls();
  scrollLog();

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, message: text }),
    });

    if (!res.ok || !res.body) {
      // The server did not keep this message, so undo it on screen and give the text back.
      /** @type {any} */
      let data = null;
      try {
        data = await res.json();
      } catch {
        // not JSON
      }
      user.wrap.remove();
      bot.wrap.remove();
      input.value = typed;
      if (res.status === 401) {
        await loadSession();
        setStatus("Your session had expired, so a new one was started. Press Send again.", true);
      } else {
        setStatus(errorText(res.status, data && data.error), true);
      }
      return;
    }

    const parser = new SseParser();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let reply = "";
    /** @param {string[]} pieces */
    const show = (pieces) => {
      for (const piece of pieces) reply += piece;
      if (pieces.length) {
        bot.body.textContent = reply;
        scrollLog();
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      show(parser.push(decoder.decode(value, { stream: true })));
    }
    show(parser.flush());

    if (!reply.trim()) {
      bot.body.textContent = "The model sent no reply. Try again.";
      bot.wrap.classList.add("error");
    } else if (!parser.done || parser.truncated) {
      bot.wrap.append(el("p", "note", "This reply was cut off."));
    }
    if (kind === "evidence") {
      state.hasEvidence = true;
      setKind("question");
    }
  } catch {
    // The connection dropped. The server keeps what it had received, so show that.
    setStatus("Connection lost. Checking what was saved…", true);
    await refreshState();
  } finally {
    state.sending = false;
    log.removeAttribute("aria-busy");
    updateControls();
    input.focus();
  }
}

async function runTriage() {
  if (state.starting || state.polling) return;
  state.starting = true;
  setStatus("");
  updateControls();
  try {
    const { res, data } = await api("/api/triage", { method: "POST" });
    if (!res.ok || !data || !data.run) {
      setStatus(errorText(res.status, data && data.error), true);
      return;
    }
    applyRun(data.run);
  } catch {
    setStatus(errorText(0, null), true);
  } finally {
    state.starting = false;
    updateControls();
  }
}

async function reset() {
  if (!state.resetArmed) {
    // Two clicks, without a modal dialog: the first arms the button.
    state.resetArmed = true;
    resetBtn.textContent = "Click again to reset";
    resetBtn.classList.add("armed");
    setTimeout(disarmReset, 4000);
    return;
  }
  disarmReset();
  try {
    const { res, data } = await api("/api/session", { method: "DELETE" });
    if (!res.ok) {
      setStatus(errorText(res.status, data && data.error), true);
      return;
    }
    renderMessages([]);
    applyRun(null);
    setKind("question");
    setStatus("Session cleared.");
  } catch {
    setStatus(errorText(0, null), true);
  }
  updateControls();
}

function disarmReset() {
  state.resetArmed = false;
  resetBtn.textContent = "Reset";
  resetBtn.classList.remove("armed");
}

// ---------- voice input (fills the textbox only; feature-detected) ----------

function setupVoice() {
  const w = /** @type {any} */ (window);
  const Recognition = w.SpeechRecognition || w.webkitSpeechRecognition;
  if (!Recognition) return; // the button stays hidden

  micBtn.hidden = false;
  /** @type {any} */
  let recognition = null;
  let base = "";

  const stop = () => {
    micBtn.setAttribute("aria-pressed", "false");
    micBtn.textContent = "Dictate";
    recognition = null;
  };

  micBtn.addEventListener("click", () => {
    if (recognition) {
      recognition.stop();
      return;
    }
    recognition = new Recognition();
    recognition.lang = navigator.language || "en-US";
    recognition.interimResults = true;
    recognition.continuous = false;
    base = input.value;
    recognition.onresult = (/** @type {any} */ event) => {
      let heard = "";
      for (const result of event.results) heard += result[0].transcript;
      const gap = base && !/\s$/.test(base) ? " " : "";
      input.value = base + gap + heard;
      updateControls();
    };
    recognition.onerror = (/** @type {any} */ event) => {
      setStatus(
        event.error === "not-allowed" || event.error === "service-not-allowed"
          ? "Microphone access is blocked. Allow it in your browser to dictate."
          : "Dictation stopped. Try again, or type instead.",
        true,
      );
    };
    recognition.onend = stop;
    try {
      recognition.start();
      micBtn.setAttribute("aria-pressed", "true");
      micBtn.textContent = "Stop";
    } catch {
      stop();
    }
  });
}

// ---------- wiring ----------

kindButtons.evidence.addEventListener("click", () => setKind("evidence"));
kindButtons.question.addEventListener("click", () => setKind("question"));
input.addEventListener("input", updateControls);
input.addEventListener("paste", (event) => {
  const pasted = event.clipboardData?.getData("text") ?? "";
  if (pasted && suggestKind(pasted) === "evidence") setKind("evidence");
});
input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void send();
  }
});
$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  void send();
});
triageBtn.addEventListener("click", () => void runTriage());
resetBtn.addEventListener("click", () => void reset());

setupVoice();
updateControls();
loadSession().catch(() => {
  setStatus("Couldn't start a session. Reload the page.", true);
  reportEl.replaceChildren(el("p", "empty", "Run triage to get a summary, severity, likely causes and a prioritised checklist."));
});
