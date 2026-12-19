import type { Env } from "./env";
import {
  MAX_BODY_BYTES,
  SECURITY_HEADERS,
  clientIp,
  getSessionId,
  isJsonContentType,
  isSameOrigin,
  isStateChanging,
  newSessionId,
  parseChatBody,
  readBodyText,
  sessionCookie,
} from "./http";
import { isRunId } from "./runs";
import { LIMITS } from "./schema";

// Cloudflare finds these classes by name, from the Worker's exports.
export { TriageSession } from "./session";
export { TriageRun } from "./triage";

/** Every response from this file goes through here, so the security headers can never be forgotten. */
function reply(body: BodyInit | null, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, ...headers } });
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return reply(JSON.stringify(data), status, { "content-type": "application/json; charset=utf-8", ...headers });
}

const fail = (status: number, error: string, headers: Record<string, string> = {}) => json({ error }, status, headers);

const tooMany = () => fail(429, "Too many requests. Wait a minute and try again.", { "retry-after": "60" });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (e) {
      // Log for us (no user text); tell the user nothing about the internals.
      console.error("unhandled error:", e instanceof Error ? e.name : "unknown");
      return fail(500, "Something went wrong. Try again in a moment.");
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  // Static files are served by the assets binding before this runs; anything else that gets here is unknown.
  if (!path.startsWith("/api/")) return reply("Not found", 404, { "content-type": "text/plain; charset=utf-8" });

  const allow = (methods: string) => fail(405, "Method not allowed.", { allow: methods });

  // CSRF guard on everything that changes state, DELETE included.
  if (isStateChanging(method) && !isSameOrigin(request.headers, url)) {
    return fail(403, "Cross-site requests are not allowed.");
  }

  const sid = getSessionId(request.headers.get("cookie"));
  const session = (id: string) => env.SESSION.get(env.SESSION.idFromName(id));
  const needSession = () => fail(401, "No session. Reload the page to start one.");

  // ---- /api/session ----
  if (path === "/api/session") {
    if (method === "GET") {
      if (!sid) return needSession();
      return json(await view(session(sid)));
    }
    if (method === "POST") {
      // Create the session if the browser has none; otherwise just hand back the existing one.
      const id = sid ?? newSessionId();
      const headers: Record<string, string> = sid ? {} : { "set-cookie": sessionCookie(id, url.protocol === "https:") };
      return json(await view(session(id)), 200, headers);
    }
    if (method === "DELETE") {
      if (!sid) return needSession();
      await session(sid).reset();
      return json({ ok: true });
    }
    return allow("GET, POST, DELETE");
  }

  // ---- /api/chat ----
  if (path === "/api/chat") {
    if (method !== "POST") return allow("POST");
    if (!sid) return needSession();
    if (!isJsonContentType(request.headers.get("content-type"))) {
      return fail(415, "Send the message as application/json.");
    }
    if (!(await env.CHAT_LIMIT.limit({ key: clientIp(request.headers) })).success) return tooMany();

    const raw = await readBodyText(request, MAX_BODY_BYTES);
    if (!raw.ok) return fail(413, "That request is too large.");
    const input = parseChatBody(raw.text);
    if (!input.ok) return fail(input.status, input.error);

    const result = await session(sid).chat(input.kind, input.message);
    if (!result.ok) return fail(result.status, result.error);
    return reply(result.stream, 200, {
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    });
  }

  // ---- /api/triage ----
  if (path === "/api/triage") {
    if (method !== "POST") return allow("POST");
    if (!sid) return needSession();
    if (!(await env.TRIAGE_LIMIT.limit({ key: clientIp(request.headers) })).success) return tooMany();

    const result = await session(sid).startTriage(sid);
    if (!result.ok) return fail(result.status, result.error);
    // 202 when a new run was started, 200 when an existing run for the same evidence was returned.
    return json({ run: result.run }, result.created ? 202 : 200);
  }

  // ---- /api/triage/:runId ----
  const run = /^\/api\/triage\/([^/]+)$/.exec(path);
  if (run) {
    if (method !== "GET") return allow("GET");
    if (!sid) return needSession();
    const runId = run[1] ?? "";
    // A run id starts with its own session id, so another session's run id is refused outright.
    if (!isRunId(runId) || !runId.startsWith(sid)) return fail(404, "No such analysis.");
    const found = await session(sid).getRun(runId);
    return found ? json({ run: found }) : fail(404, "No such analysis.");
  }

  return fail(404, "Not found.");
}

async function view(stub: DurableObjectStub<import("./session").TriageSession>) {
  const state = await stub.getState();
  return { ...state, limits: { messageChars: LIMITS.messageChars, maxMessages: LIMITS.maxMessages } };
}
