// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Tests run from the project root. (jsdom replaces URL, which breaks fs with import.meta.url.)
const page = readFileSync(join(process.cwd(), "public", "index.html"), "utf8");

const RUN = "0123456789abcdef0123456789abcdef-3-1";
const LIMITS = { messageChars: 8000, maxMessages: 40 };

type Msg = { id: number; role: "user" | "assistant"; kind: "evidence" | "question" | "reply"; content: string; status?: "complete" | "partial" };
const state = (over: Record<string, unknown> = {}) => ({ messages: [] as Msg[], run: null as unknown, limits: LIMITS, ...over });

const RESULT = {
  title: "DB outage",
  summary: "Primary DB went away.",
  impact: "Checkout is down.",
  keyFacts: ["12:01 connection refused"],
  severity: "high",
  confidence: "medium",
  severityRationale: "Every checkout fails.",
  securityCauses: ["Credential stuffing load. Evidence: 429s"],
  reliabilityCauses: [],
  p0: ["Fail over to the replica"],
  p1: [],
  p2: [],
  p3: ["Add pool alert"],
  generatedAt: "2026-01-01T00:00:00.000Z",
};

type Reply = { status?: number; json?: unknown; chunks?: string[]; failAfterChunks?: boolean };
type Call = { method: string; path: string; body: any };

/** A fake server: `handler` decides each reply. Every request is recorded. */
function serve(handler: (call: Call) => Reply) {
  const calls: Call[] = [];
  const enc = new TextEncoder();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call: Call = { method: init.method ?? "GET", path: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      const r = handler(call);
      if (r.chunks) {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            for (const chunk of r.chunks!) c.enqueue(enc.encode(chunk));
            if (r.failAfterChunks) c.error(new Error("connection reset"));
            else c.close();
          },
        });
        return new Response(stream, { status: r.status ?? 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

const sse = (...pieces: string[]) => pieces.map((p) => `data: ${JSON.stringify({ response: p })}\n\n`);
const DONE = "data: [DONE]\n\n";

const $ = (id: string) => document.getElementById(id)!;
const settle = async () => {
  for (let i = 0; i < 8; i++) await vi.advanceTimersByTimeAsync(0);
};

async function mount() {
  vi.resetModules();
  const doc = new DOMParser().parseFromString(page, "text/html");
  document.body.replaceChildren(...Array.from(doc.body.childNodes));
  await import("../../public/app.js");
  await settle();
}

async function type(text: string) {
  const input = $("input") as HTMLTextAreaElement;
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
}

async function click(id: string) {
  $(id).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  await settle();
}

const logText = () => $("log").textContent ?? "";
const reportText = () => $("report").textContent ?? "";
const status = () => $("status");

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as any).webkitSpeechRecognition;
  document.body.replaceChildren();
});

describe("loading and restoring", () => {
  it("restores the conversation, a cut-off reply and a finished report after a reload, as plain text", async () => {
    serve(() => ({
      json: state({
        messages: [
          { id: 1, role: "user", kind: "evidence", content: 'ERROR <img src=x onerror="alert(1)"> db down' },
          { id: 2, role: "assistant", kind: "reply", content: "It looks like <b>pool</b> exhaustion", status: "partial" },
        ],
        run: { id: RUN, status: "done", result: { ...RESULT, title: "<script>alert(1)</script> DB outage", notice: "2 older messages were left out." } },
      }),
    }));
    await mount();

    expect(logText()).toContain('ERROR <img src=x onerror="alert(1)"> db down'); // shown literally
    expect(logText()).toContain("It looks like <b>pool</b> exhaustion");
    expect(logText()).toContain("This reply was cut off.");
    expect(document.querySelector("img, script, b")).toBeNull(); // nothing was turned into markup
    expect(reportText()).toContain("<script>alert(1)</script> DB outage");
    expect(document.querySelector(".sev.high")?.textContent).toBe("HIGH");
    expect(reportText()).toContain("Fail over to the replica");
    expect(reportText()).toContain("P0 · Do now");
    expect(reportText()).toContain("P3 · Follow-ups");
    expect(reportText()).not.toContain("P1 ·"); // empty priorities are left out
    expect(reportText()).toContain("None suggested by the evidence."); // empty reliability causes
    expect(reportText()).toContain("2 older messages were left out.");
    expect(($("triage") as HTMLButtonElement).disabled).toBe(false);
  });

  it("starts a session when the browser has none", async () => {
    const calls = serve((c) => (c.method === "GET" ? { status: 401, json: { error: "No session" } } : { json: state() }));
    await mount();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/session", "POST /api/session"]);
    expect(logText()).toContain("Nothing here yet");
    expect(($("triage") as HTMLButtonElement).disabled).toBe(true); // no evidence yet
  });

  it("says so when the server cannot be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    await mount();
    expect(status().textContent).toMatch(/Couldn't start a session/);
    expect(status().className).toContain("error");
  });

  it("resumes polling a run that was still going when the page was reloaded", async () => {
    let polls = 0;
    serve((c) => {
      if (c.path === "/api/session") return { json: state({ messages: [{ id: 1, role: "user", kind: "evidence", content: "log" }], run: { id: RUN, status: "running" } }) };
      polls++;
      return { json: { run: polls < 2 ? { id: RUN, status: "running" } : { id: RUN, status: "done", result: RESULT } } };
    });
    await mount();
    expect(reportText()).toContain("Analysing the evidence");
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(reportText()).toContain("DB outage");
  });
});

describe("chat", () => {
  it("streams a reply into the log as it arrives", async () => {
    const calls = serve((c) => (c.path === "/api/chat" ? { chunks: [...sse("Hel", "lo there"), DONE] } : { json: state() }));
    await mount();
    await type("why is checkout failing?");
    await click("send");

    const chat = calls.find((c) => c.path === "/api/chat")!;
    expect(chat.body).toEqual({ kind: "question", message: "why is checkout failing?" });
    expect(logText()).toContain("why is checkout failing?");
    expect(logText()).toContain("Hello there");
    expect(($("input") as HTMLTextAreaElement).value).toBe("");
    expect(($("send") as HTMLButtonElement).disabled).toBe(true); // empty box
    expect(logText()).not.toContain("cut off");
  });

  it("selects Evidence for a long paste, sends it as evidence, then goes back to Question and enables Run triage", async () => {
    const calls = serve((c) => (c.path === "/api/chat" ? { chunks: [...sse("Got it."), DONE] } : { json: state() }));
    await mount();
    expect($("kind-question").getAttribute("aria-pressed")).toBe("true");

    const log = "2026-01-01T12:00:01Z ERROR connection refused\n".repeat(6);
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => log } });
    $("input").dispatchEvent(paste);
    expect($("kind-evidence").getAttribute("aria-pressed")).toBe("true");

    await type(log);
    await click("send");
    expect(calls.find((c) => c.path === "/api/chat")!.body.kind).toBe("evidence");
    expect($("kind-question").getAttribute("aria-pressed")).toBe("true");
    expect(($("triage") as HTMLButtonElement).disabled).toBe(false);
  });

  it("does not switch to Evidence for a short paste, and the toggle works by hand", async () => {
    serve(() => ({ json: state() }));
    await mount();
    const paste = new Event("paste", { bubbles: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "short note" } });
    $("input").dispatchEvent(paste);
    expect($("kind-question").getAttribute("aria-pressed")).toBe("true");
    await click("kind-evidence");
    expect($("kind-evidence").getAttribute("aria-pressed")).toBe("true");
    expect($("kind-question").getAttribute("aria-pressed")).toBe("false");
  });

  it("sends with Ctrl+Enter", async () => {
    const calls = serve((c) => (c.path === "/api/chat" ? { chunks: [...sse("ok"), DONE] } : { json: state() }));
    await mount();
    await type("hello");
    $("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(calls.some((c) => c.path === "/api/chat")).toBe(true);
  });

  it("undoes a message the server refused and gives the text back with the server's reason", async () => {
    serve((c) => (c.path === "/api/chat" ? { status: 409, json: { error: "Wait for the current reply to finish." } } : { json: state() }));
    await mount();
    await type("my question");
    await click("send");
    expect(logText()).not.toContain("my question");
    expect(($("input") as HTMLTextAreaElement).value).toBe("my question");
    expect(status().textContent).toBe("Wait for the current reply to finish.");
    expect(status().className).toContain("error");
    expect(($("send") as HTMLButtonElement).disabled).toBe(false);
  });

  it("marks a reply that ended without the model's 'done' marker as cut off", async () => {
    serve((c) => (c.path === "/api/chat" ? { chunks: sse("half a thou") } : { json: state() }));
    await mount();
    await type("q");
    await click("send");
    expect(logText()).toContain("half a thou");
    expect(logText()).toContain("This reply was cut off.");
  });

  it("shows a clear message when the model sends nothing", async () => {
    serve((c) => (c.path === "/api/chat" ? { chunks: [DONE] } : { json: state() }));
    await mount();
    await type("q");
    await click("send");
    expect(logText()).toContain("The model sent no reply.");
  });

  it("re-syncs from the server when the connection drops mid-reply", async () => {
    let sessionLoads = 0;
    serve((c) => {
      if (c.path === "/api/chat") return { chunks: sse("It looks like"), failAfterChunks: true };
      sessionLoads++;
      return {
        json:
          sessionLoads === 1
            ? state()
            : state({
                messages: [
                  { id: 1, role: "user", kind: "question", content: "q" },
                  { id: 2, role: "assistant", kind: "reply", content: "It looks like a timeout", status: "partial" },
                ],
              }),
      };
    });
    await mount();
    await type("q");
    await click("send");
    expect(sessionLoads).toBe(2);
    expect(logText()).toContain("It looks like a timeout"); // what the server saved
    expect(logText()).toContain("This reply was cut off.");
    expect(status().textContent).toBe("");
    expect(($("send") as HTMLButtonElement).disabled).toBe(true);
  });

  it("blocks sending past the length limit and shows the count in red", async () => {
    const calls = serve(() => ({ json: state() }));
    await mount();
    await type("x".repeat(LIMITS.messageChars + 1));
    expect(($("send") as HTMLButtonElement).disabled).toBe(true);
    expect($("count").className).toContain("over");
    expect($("count").textContent).toBe("8,001 / 8,000");
    expect(calls.some((c) => c.path === "/api/chat")).toBe(false);
  });
});

describe("triage", () => {
  const withEvidence = () => state({ messages: [{ id: 1, role: "user", kind: "evidence", content: "ERROR db down" }] });

  it("starts a run, shows progress, polls, then shows the report", async () => {
    let polls = 0;
    serve((c) => {
      if (c.method === "POST" && c.path === "/api/triage") return { status: 202, json: { run: { id: RUN, status: "running" } } };
      if (c.path === `/api/triage/${RUN}`) {
        polls++;
        return { json: { run: polls < 2 ? { id: RUN, status: "running" } : { id: RUN, status: "done", result: RESULT } } };
      }
      return { json: withEvidence() };
    });
    await mount();
    await click("triage");
    expect(reportText()).toContain("Analysing the evidence");
    expect(($("triage") as HTMLButtonElement).disabled).toBe(true); // no second click while it runs

    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(reportText()).toContain("DB outage");
    expect(document.querySelector(".sev.high")).not.toBeNull();
    expect(($("triage") as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a failed run's reason and lets the user try again", async () => {
    let starts = 0;
    const calls = serve((c) => {
      if (c.method === "POST" && c.path === "/api/triage") {
        starts++;
        return { status: 202, json: { run: { id: RUN, status: "running" } } };
      }
      if (c.path === `/api/triage/${RUN}`) {
        return { json: { run: { id: RUN, status: "failed", error: "The model could not produce a valid report for this input." } } };
      }
      return { json: withEvidence() };
    });
    await mount();
    await click("triage");
    await settle();
    expect(reportText()).toContain("The analysis didn't finish");
    expect(reportText()).toContain("The model could not produce a valid report for this input.");
    expect(($("triage") as HTMLButtonElement).disabled).toBe(false);

    const retry = Array.from(document.querySelectorAll("#report button")).find((b) => b.textContent === "Try again")!;
    retry.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(starts).toBe(2);
    expect(calls.filter((c) => c.path === "/api/triage" && c.method === "POST")).toHaveLength(2);
  });

  it("shows the server's reason when a run can't be started (cooldown, no evidence)", async () => {
    serve((c) => (c.method === "POST" && c.path === "/api/triage" ? { status: 429, json: { error: "Please wait 40s before starting another analysis." } } : { json: withEvidence() }));
    await mount();
    await click("triage");
    expect(status().textContent).toBe("Please wait 40s before starting another analysis.");
    expect(reportText()).not.toContain("Analysing");
    expect(($("triage") as HTMLButtonElement).disabled).toBe(false);
  });

  it("gives up politely if a run is gone", async () => {
    serve((c) => {
      if (c.method === "POST" && c.path === "/api/triage") return { status: 202, json: { run: { id: RUN, status: "running" } } };
      if (c.path === `/api/triage/${RUN}`) return { status: 404, json: { error: "No such analysis." } };
      return { json: withEvidence() };
    });
    await mount();
    await click("triage");
    await settle();
    expect(reportText()).toContain("no longer available");
  });

  it("stops polling after the time limit instead of spinning forever", async () => {
    const calls = serve((c) => {
      if (c.method === "POST" && c.path === "/api/triage") return { status: 202, json: { run: { id: RUN, status: "running" } } };
      if (c.path === `/api/triage/${RUN}`) return { json: { run: { id: RUN, status: "running" } } };
      return { json: withEvidence() };
    });
    await mount();
    await click("triage");
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    await settle();
    expect(reportText()).toContain("taking too long");
    const polled = calls.filter((c) => c.path === `/api/triage/${RUN}`).length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls.filter((c) => c.path === `/api/triage/${RUN}`).length).toBe(polled); // no more polls
  });
});

describe("reset", () => {
  it("needs two clicks, then clears the conversation and the report", async () => {
    const calls = serve((c) =>
      c.method === "DELETE"
        ? { json: { ok: true } }
        : { json: state({ messages: [{ id: 1, role: "user", kind: "evidence", content: "log" }], run: { id: RUN, status: "done", result: RESULT } }) },
    );
    await mount();
    await click("reset");
    expect($("reset").textContent).toBe("Click again to reset");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    await click("reset");
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/api/session")).toBe(true);
    expect(logText()).toContain("Nothing here yet");
    expect(reportText()).toContain("Run triage to get a summary");
    expect(status().textContent).toBe("Session cleared.");
    expect($("reset").textContent).toBe("Reset");
    expect(($("triage") as HTMLButtonElement).disabled).toBe(true);
  });

  it("disarms itself if the second click never comes", async () => {
    const calls = serve(() => ({ json: state() }));
    await mount();
    await click("reset");
    await vi.advanceTimersByTimeAsync(4100);
    expect($("reset").textContent).toBe("Reset");
    await click("reset");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});

describe("voice input", () => {
  it("keeps the button hidden when the browser has no speech recognition", async () => {
    serve(() => ({ json: state() }));
    await mount();
    expect(($("mic") as HTMLButtonElement).hidden).toBe(true);
  });

  it("fills only the textbox, and sends nothing to the server", async () => {
    let recognition: any;
    (window as any).webkitSpeechRecognition = class {
      lang = "";
      interimResults = false;
      onresult: any;
      onend: any;
      onerror: any;
      constructor() {
        recognition = this;
      }
      start() {}
      stop() {
        this.onend?.();
      }
    };
    const calls = serve(() => ({ json: state() }));
    await mount();
    const mic = $("mic") as HTMLButtonElement;
    expect(mic.hidden).toBe(false);

    await type("Already typed");
    await click("mic");
    expect(mic.getAttribute("aria-pressed")).toBe("true");
    recognition.onresult({ results: [[{ transcript: "disk is full" }]] });
    expect(($("input") as HTMLTextAreaElement).value).toBe("Already typed disk is full");
    expect(($("send") as HTMLButtonElement).disabled).toBe(false);

    await click("mic"); // stop
    expect(mic.textContent).toBe("Dictate");
    expect(calls.map((c) => c.path)).toEqual(["/api/session"]); // nothing but the session load
  });

  it("explains a blocked microphone", async () => {
    let recognition: any;
    (window as any).webkitSpeechRecognition = class {
      onerror: any;
      onend: any;
      constructor() {
        recognition = this;
      }
      start() {}
      stop() {}
    };
    serve(() => ({ json: state() }));
    await mount();
    await click("mic");
    recognition.onerror({ error: "not-allowed" });
    expect(status().textContent).toMatch(/Microphone access is blocked/);
  });
});
