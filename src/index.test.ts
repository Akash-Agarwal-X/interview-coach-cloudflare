import { beforeEach, describe, expect, it, vi } from "vitest";

// The Workers runtime classes are not available here; these stand-ins let the Worker module load.
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
  WorkflowEntrypoint: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));

const worker = (await import("./index")).default;
const { LIMITS } = await import("./schema");

const SID = "0123456789abcdef0123456789abcdef";
const RUN = `${SID}-3-1`;
const ORIGIN = "https://triage.example.com";

function makeEnv(over: { chat?: unknown; triage?: unknown; chatLimit?: boolean; triageLimit?: boolean } = {}) {
  const stub = {
    getState: vi.fn(async () => ({ messages: [], run: null })),
    reset: vi.fn(async () => undefined),
    chat: vi.fn(async () => over.chat ?? { ok: true, stream: new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('data: {"response":"hi"}\n\n')), c.close()) }) }),
    startTriage: vi.fn(async () => over.triage ?? { ok: true, created: true, run: { id: RUN, status: "running", createdAt: 1 } }),
    getRun: vi.fn(async (id: string) => (id === RUN ? { id, status: "done", createdAt: 1 } : null)),
  };
  const env = {
    SESSION: { idFromName: vi.fn((n: string) => n), get: vi.fn(() => stub) },
    CHAT_LIMIT: { limit: vi.fn(async () => ({ success: over.chatLimit ?? true })) },
    TRIAGE_LIMIT: { limit: vi.fn(async () => ({ success: over.triageLimit ?? true })) },
    AI: {},
    TRIAGE: {},
  };
  return { env, stub };
}

type Init = { method?: string; headers?: Record<string, string>; body?: string; cookie?: boolean };
async function call(path: string, env: unknown, init: Init = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.cookie !== false) headers.cookie = `sid=${SID}`;
  const req = new Request(ORIGIN + path, { method: init.method ?? "GET", headers, body: init.body });
  return worker.fetch(req, env as never);
}
const jsonPost = (body: unknown, extra: Record<string, string> = {}): Init => ({
  method: "POST",
  headers: { "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});

describe("security headers", () => {
  it("are on every kind of /api response: success, errors, stream, 404, 405, 500", async () => {
    const { env, stub } = makeEnv();
    const responses = [
      await call("/api/session", env), // 200
      await call("/api/session", env, { cookie: false }), // 401
      await call("/api/session", env, { method: "POST", headers: { origin: "https://evil.example.net" } }), // 403
      await call("/api/nothing", env), // 404
      await call("/api/session", env, { method: "PUT" }), // 405
      await call("/api/chat", env, jsonPost({ kind: "question", message: "hi" })), // 200 stream
      await call("/api/chat", env, jsonPost({ kind: "bad", message: "hi" })), // 400
    ];
    stub.getState.mockRejectedValueOnce(new Error("boom"));
    responses.push(await call("/api/session", env)); // 500
    expect(responses.map((r) => r.status)).toEqual([200, 401, 403, 404, 405, 200, 400, 500]);
    for (const r of responses) {
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
  });
  it("also covers non-/api paths that reach the Worker", async () => {
    const r = await call("/nope", makeEnv().env);
    expect(r.status).toBe(404);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("cross-site protection on state-changing routes", () => {
  const routes: [string, Init][] = [
    ["/api/session", { method: "POST" }],
    ["/api/session", { method: "DELETE" }],
    ["/api/chat", jsonPost({ kind: "question", message: "hi" })],
    ["/api/triage", { method: "POST" }],
  ];

  it.each(routes)("%s is refused for a foreign Origin, before anything runs", async (path, init) => {
    const { env, stub } = makeEnv();
    const r = await call(path, env, { ...init, headers: { ...init.headers, origin: "https://evil.example.net" } });
    expect(r.status).toBe(403);
    expect(env.SESSION.get).not.toHaveBeenCalled();
    expect(env.CHAT_LIMIT.limit).not.toHaveBeenCalled();
    expect(stub.reset).not.toHaveBeenCalled();
  });

  it.each(routes)("%s is refused for Sec-Fetch-Site cross-site / same-site / none", async (path, init) => {
    for (const site of ["cross-site", "same-site", "none"]) {
      const { env } = makeEnv();
      const r = await call(path, env, { ...init, headers: { ...init.headers, "sec-fetch-site": site } });
      expect(r.status).toBe(403);
    }
  });

  it.each(routes)("%s is allowed from the same origin", async (path, init) => {
    const { env } = makeEnv();
    const r = await call(path, env, { ...init, headers: { ...init.headers, origin: ORIGIN, "sec-fetch-site": "same-origin" } });
    expect(r.status).not.toBe(403);
  });

  it("does not block reads (GET) from other origins; there are no CORS headers so they cannot read the reply", async () => {
    const r = await call("/api/session", makeEnv().env, { headers: { origin: "https://evil.example.net" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("/api/session", () => {
  it("POST creates a session with a safe cookie when there is none", async () => {
    const { env } = makeEnv();
    const r = await call("/api/session", env, { method: "POST", cookie: false });
    expect(r.status).toBe(200);
    const cookie = r.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^sid=[a-f0-9]{32};/);
    for (const part of ["HttpOnly", "SameSite=Strict", "Path=/"]) expect(cookie).toContain(part);
    expect(cookie).toContain("; Secure"); // the test URL is https
    const body = (await r.json()) as { messages: unknown[]; limits: { messageChars: number } };
    expect(body.messages).toEqual([]);
    expect(body.limits.messageChars).toBe(LIMITS.messageChars);
  });
  it("POST reuses an existing session and sets no new cookie", async () => {
    const { env } = makeEnv();
    const r = await call("/api/session", env, { method: "POST" });
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(env.SESSION.idFromName).toHaveBeenCalledWith(SID);
  });
  it("omits Secure on plain http (local development)", async () => {
    const { env } = makeEnv();
    const req = new Request("http://localhost:8787/api/session", { method: "POST" });
    const r = await worker.fetch(req, env as never);
    expect(r.headers.get("set-cookie")).not.toContain("Secure");
  });
  it("GET needs a session", async () => {
    expect((await call("/api/session", makeEnv().env, { cookie: false })).status).toBe(401);
    expect((await call("/api/session", makeEnv().env, { headers: { cookie: "sid=not-valid" }, cookie: false })).status).toBe(401);
  });
  it("DELETE resets that session only", async () => {
    const { env, stub } = makeEnv();
    const r = await call("/api/session", env, { method: "DELETE" });
    expect(r.status).toBe(200);
    expect(stub.reset).toHaveBeenCalledTimes(1);
    expect(env.SESSION.idFromName).toHaveBeenCalledWith(SID);
  });
  it("DELETE without a session is a 401, not a reset", async () => {
    const { env, stub } = makeEnv();
    expect((await call("/api/session", env, { method: "DELETE", cookie: false })).status).toBe(401);
    expect(stub.reset).not.toHaveBeenCalled();
  });
  it("tells a caller the allowed methods", async () => {
    const r = await call("/api/session", makeEnv().env, { method: "PATCH" });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET, POST, DELETE");
  });
});

describe("/api/chat", () => {
  beforeEach(() => vi.clearAllMocks());

  it("streams the reply as server-sent events", async () => {
    const { env, stub } = makeEnv();
    const r = await call("/api/chat", env, jsonPost({ kind: "evidence", message: " ERROR db down " }));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    expect(await r.text()).toContain('"response":"hi"');
    expect(stub.chat).toHaveBeenCalledWith("evidence", "ERROR db down");
  });
  it("requires a session", async () => {
    expect((await call("/api/chat", makeEnv().env, { ...jsonPost({ kind: "question", message: "x" }), cookie: false })).status).toBe(401);
  });
  it("requires application/json (the types a cross-site form could send are refused)", async () => {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const { env, stub } = makeEnv();
      const r = await call("/api/chat", env, { method: "POST", headers: { "content-type": type }, body: '{"kind":"question","message":"x"}' });
      expect(r.status).toBe(415);
      expect(stub.chat).not.toHaveBeenCalled();
    }
    const none = await call("/api/chat", makeEnv().env, { method: "POST", body: "{}" });
    expect([415, 400]).toContain(none.status);
  });
  it("validates the kind and message, without calling the model", async () => {
    for (const bad of [
      { kind: "log", message: "x" },
      { message: "x" },
      { kind: "question" },
      { kind: "question", message: "   " },
      { kind: "question", message: 7 },
    ]) {
      const { env, stub } = makeEnv();
      const r = await call("/api/chat", env, jsonPost(bad));
      expect(r.status).toBe(400);
      expect(stub.chat).not.toHaveBeenCalled();
    }
    const { env } = makeEnv();
    const notJson = await call("/api/chat", env, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
    expect(notJson.status).toBe(400);
  });
  it("rejects an oversized message (413) and an oversized body (413)", async () => {
    const { env, stub } = makeEnv();
    expect((await call("/api/chat", env, jsonPost({ kind: "evidence", message: "x".repeat(LIMITS.messageChars + 1) }))).status).toBe(413);
    const huge = await call("/api/chat", env, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(60 * 1024) });
    expect(huge.status).toBe(413);
    expect(stub.chat).not.toHaveBeenCalled();
  });
  it("rate limits per IP, and passes the IP to the limiter", async () => {
    const limited = makeEnv({ chatLimit: false });
    const r = await call("/api/chat", limited.env, jsonPost({ kind: "question", message: "x" }, { "cf-connecting-ip": "203.0.113.9" }));
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("60");
    expect(limited.stub.chat).not.toHaveBeenCalled();
    const ok = makeEnv();
    await call("/api/chat", ok.env, jsonPost({ kind: "question", message: "x" }, { "cf-connecting-ip": "203.0.113.9" }));
    expect(ok.env.CHAT_LIMIT.limit).toHaveBeenCalledWith({ key: "203.0.113.9" });
    expect(ok.env.TRIAGE_LIMIT.limit).not.toHaveBeenCalled();
  });
  it("passes the Durable Object's refusals through with their status and message", async () => {
    for (const status of [409, 413, 502]) {
      const { env } = makeEnv({ chat: { ok: false, status, error: "nope: " + status } });
      const r = await call("/api/chat", env, jsonPost({ kind: "question", message: "x" }));
      expect(r.status).toBe(status);
      expect(await r.json()).toEqual({ error: "nope: " + status });
    }
  });
});

describe("/api/triage", () => {
  it("returns 202 for a new run and 200 for an existing one", async () => {
    const created = await call("/api/triage", makeEnv().env, { method: "POST" });
    expect(created.status).toBe(202);
    expect(((await created.json()) as { run: { id: string } }).run.id).toBe(RUN);
    const again = await call("/api/triage", makeEnv({ triage: { ok: true, created: false, run: { id: RUN, status: "running", createdAt: 1 } } }).env, { method: "POST" });
    expect(again.status).toBe(200);
  });
  it("hands the session id to the Durable Object so the run id is built from it", async () => {
    const { env, stub } = makeEnv();
    await call("/api/triage", env, { method: "POST" });
    expect(stub.startTriage).toHaveBeenCalledWith(SID);
  });
  it("needs a session, uses its own rate limit, and passes refusals through", async () => {
    expect((await call("/api/triage", makeEnv().env, { method: "POST", cookie: false })).status).toBe(401);
    const limited = makeEnv({ triageLimit: false });
    expect((await call("/api/triage", limited.env, { method: "POST" })).status).toBe(429);
    expect(limited.env.CHAT_LIMIT.limit).not.toHaveBeenCalled();
    expect(limited.stub.startTriage).not.toHaveBeenCalled();
    const empty = makeEnv({ triage: { ok: false, status: 400, error: "Paste some evidence first." } });
    const r = await call("/api/triage", empty.env, { method: "POST" });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "Paste some evidence first." });
  });
  it("only allows POST", async () => {
    expect((await call("/api/triage", makeEnv().env)).status).toBe(405);
  });
});

describe("/api/triage/:runId", () => {
  it("returns the run, only to its own session", async () => {
    const { env, stub } = makeEnv();
    const r = await call(`/api/triage/${RUN}`, env);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { run: { status: string } }).run.status).toBe("done");
    expect(stub.getRun).toHaveBeenCalledWith(RUN);
  });
  it("404s a malformed id, an unknown id, and another session's run id, without querying for the foreign one", async () => {
    const { env, stub } = makeEnv();
    for (const id of ["abc", "..%2f..", `${SID}-0-1`, "x".repeat(120)]) {
      expect((await call(`/api/triage/${id}`, env)).status).toBe(404);
    }
    expect((await call(`/api/triage/${SID}-9-1`, env)).status).toBe(404); // well-formed, not found
    const foreign = `${"f".repeat(32)}-3-1`;
    expect((await call(`/api/triage/${foreign}`, env)).status).toBe(404);
    expect(stub.getRun).not.toHaveBeenCalledWith(foreign);
  });
  it("needs a session and only allows GET", async () => {
    expect((await call(`/api/triage/${RUN}`, makeEnv().env, { cookie: false })).status).toBe(401);
    expect((await call(`/api/triage/${RUN}`, makeEnv().env, { method: "POST" })).status).toBe(405);
  });
});

describe("errors never leak", () => {
  it("returns a generic 500 and no internal detail when something throws", async () => {
    const { env, stub } = makeEnv();
    stub.chat.mockRejectedValueOnce(new Error("SQLITE_ERROR: no such table secret_table at /srv/app.ts:42"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await call("/api/chat", env, jsonPost({ kind: "question", message: "my password is hunter2" }));
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(text).not.toMatch(/SQLITE|secret_table|app\.ts/);
    expect(JSON.parse(text)).toEqual({ error: "Something went wrong. Try again in a moment." });
    // The log line names the error class only; it does not contain what the user pasted.
    expect(JSON.stringify(spy.mock.calls)).not.toContain("hunter2");
    spy.mockRestore();
  });
});
