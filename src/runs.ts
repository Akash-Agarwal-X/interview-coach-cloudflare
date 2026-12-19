/**
 * Pure helpers for the Durable Object, kept free of the Workers runtime so
 * they can be unit-tested directly.
 */

/** A session id is 128 random bits in hex (it is also the Durable Object's name). */
export const SESSION_ID = /^[a-f0-9]{32}$/;

/** Workflow instance ids may be at most 100 characters. */
export const MAX_RUN_ID = 100;

/** `<session>-<last user message id>-<attempt>`: the same evidence snapshot always maps to the same id. */
export function makeRunId(sessionId: string, snapshotId: number, attempt: number): string {
  const id = `${sessionId}-${snapshotId}-${attempt}`;
  if (!SESSION_ID.test(sessionId) || !Number.isInteger(snapshotId) || snapshotId < 1 || !Number.isInteger(attempt) || attempt < 1) {
    throw new Error("invalid run id parts");
  }
  if (id.length > MAX_RUN_ID) throw new Error("run id too long");
  return id;
}

/** True when `id` has the shape makeRunId produces (used to reject junk ids from the URL). */
export function isRunId(id: string): boolean {
  return id.length <= MAX_RUN_ID && /^[a-f0-9]{32}-[1-9]\d{0,14}-[1-9]\d{0,5}$/.test(id);
}

/** Workflows reports a duplicate instance id with this text in the error message. */
export function isAlreadyExists(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return message.includes("(instance.already_exists)");
}

export type RunStatus = "running" | "done" | "failed";

export type TriageDecision =
  | { action: "reuse" }
  | { action: "wait"; seconds: number }
  | { action: "create"; attempt: number };

/**
 * What to do when the user asks for a triage run on the current evidence.
 *  - a running or finished run for the same snapshot is reused (so double
 *    clicks and page reloads never start a second one);
 *  - a failed run may be retried as a new attempt;
 *  - starting a new run is limited by a cooldown across the whole session.
 */
export function decideTriageStart(
  latestForSnapshot: { status: RunStatus; attempt: number } | null,
  lastRunCreatedAt: number | null,
  now: number,
  cooldownMs: number,
): TriageDecision {
  if (latestForSnapshot && (latestForSnapshot.status === "running" || latestForSnapshot.status === "done")) {
    return { action: "reuse" };
  }
  if (lastRunCreatedAt !== null && now - lastRunCreatedAt < cooldownMs) {
    return { action: "wait", seconds: Math.max(1, Math.ceil((cooldownMs - (now - lastRunCreatedAt)) / 1000)) };
  }
  return { action: "create", attempt: (latestForSnapshot?.attempt ?? 0) + 1 };
}

/**
 * Reads the server-sent-event stream Workers AI produces ("data: {"response":"..."}"
 * lines, then "data: [DONE]") and accumulates the reply text. Chunks can split
 * a line anywhere, so it buffers until it has whole lines.
 */
/**
 * The text in one streamed chunk. Workers AI sends the same text twice: in
 * choices[0].delta.content (always the exact string) and in "response", where a
 * token that looks like a number is turned into a JSON number (".113" arrives as
 * 0.113, which loses the original text). So prefer the delta, then a string
 * "response", and use a number only as a last resort.
 */
export function pieceOf(chunk: unknown): string {
  if (typeof chunk !== "object" || chunk === null) return "";
  const c = chunk as { response?: unknown; choices?: unknown };
  const first = Array.isArray(c.choices) ? (c.choices[0] as { delta?: { content?: unknown } } | undefined) : undefined;
  const delta = first?.delta?.content;
  if (typeof delta === "string") return delta;
  if (typeof c.response === "string") return c.response;
  return typeof c.response === "number" && Number.isFinite(c.response) ? String(c.response) : "";
}

export class ReplyCollector {
  text = "";
  /** True once the model's "[DONE]" marker was seen: the reply is complete. */
  done = false;
  /** True if the model stopped because it hit the token limit, so the reply ends mid-thought. */
  truncated = false;
  private buffer = "";

  push(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) this.line(line);
  }

  /** Handle a last line that had no trailing newline. */
  flush(): void {
    if (this.buffer) this.line(this.buffer);
    this.buffer = "";
  }

  private line(raw: string): void {
    const line = raw.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      this.done = true;
      return;
    }
    try {
      const chunk = JSON.parse(payload) as { choices?: Array<{ finish_reason?: unknown }> };
      this.text += pieceOf(chunk);
      if (Array.isArray(chunk?.choices) && chunk.choices[0]?.finish_reason === "length") this.truncated = true;
    } catch {
      // a keep-alive or partial line: ignore it
    }
  }
}
