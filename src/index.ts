import type { Env } from "./types";

export { CoachSession } from "./session";
export { SessionReview } from "./review";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Session ids come from the browser, so keep them to a safe, short shape. */
const validId = (id: string | null): id is string => !!id && /^[a-zA-Z0-9_-]{8,64}$/.test(id);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 }); // static files are served before this runs

    const id = url.searchParams.get("session");
    if (!validId(id)) return json({ error: "missing or invalid session id" }, 400);
    const session = env.SESSION.get(env.SESSION.idFromName(id));

    // GET /api/history -> the conversation and the review, if there is one
    if (url.pathname === "/api/history" && request.method === "GET") {
      return json({ messages: await session.getTranscript(), review: await session.getReview() });
    }

    // POST /api/chat {message} -> streamed reply (server-sent events)
    if (url.pathname === "/api/chat" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as { message?: unknown } | null;
      const message = typeof body?.message === "string" ? body.message.trim() : "";
      if (!message || message.length > 4000) return json({ error: "message must be 1-4000 characters" }, 400);
      const stream = await session.chat(message);
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
    }

    // POST /api/end -> starts the review Workflow; GET /api/review polls for it
    if (url.pathname === "/api/end" && request.method === "POST") {
      if ((await session.getTranscript()).length < 2) return json({ error: "have a short chat first" }, 400);
      const run = await env.REVIEW.create({ params: { sessionId: id } });
      return json({ workflow: run.id }, 202);
    }
    if (url.pathname === "/api/review" && request.method === "GET") {
      return json({ review: await session.getReview() });
    }

    if (url.pathname === "/api/reset" && request.method === "POST") {
      await session.reset();
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
