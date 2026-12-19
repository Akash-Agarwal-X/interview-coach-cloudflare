import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { CHAT_SYSTEM, buildChatHistory } from "./prompts";
import { ReplyCollector, decideTriageStart, isAlreadyExists, makeRunId, SESSION_ID } from "./runs";
import { KINDS, LIMITS, MODEL, type Kind, type RunView, type StoredMessage, type TriageResult } from "./schema";

export type ChatResult =
  | { ok: true; stream: ReadableStream<Uint8Array> }
  | { ok: false; status: number; error: string };

export type TriageStartResult =
  | { ok: true; created: boolean; run: RunView }
  | { ok: false; status: number; error: string };

export type SessionState = { messages: StoredMessage[]; run: RunView | null };

/** One row of the evidence the Workflow reads. */
export type EvidenceRow = { id: number; kind: Kind; content: string };

type MessageRow = { id: number; role: "user" | "assistant"; kind: Kind | "reply"; content: string; status: "complete" | "partial" };
type RunRow = {
  id: string;
  snapshot_id: number;
  attempt: number;
  status: "running" | "done" | "failed";
  result: string | null;
  error: string | null;
  created_at: number;
};

const STALE_MESSAGE = "The analysis took too long and was stopped. Try again.";

/**
 * One Durable Object per browser session. It owns the conversation and the
 * triage runs in SQLite, and it is the single writer, so the checks below
 * (message cap, one reply at a time, one run per evidence snapshot) cannot
 * race with each other: the SQL parts run with no `await` in between.
 */
export class TriageSession extends DurableObject<Env> {
  /** When the current chat reply started streaming (0 = none). Kept in memory on purpose. */
  private inflightSince = 0;
  /** Bumped by reset() so a reply that finishes afterwards is not saved into the new session. */
  private epoch = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          role TEXT NOT NULL CHECK (role IN ('user','assistant')),
          kind TEXT NOT NULL CHECK (kind IN ('evidence','question','reply')),
          content TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete','partial')),
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY,
          snapshot_id INTEGER NOT NULL,
          attempt INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('running','done','failed')),
          result TEXT,
          error TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS runs_snapshot ON runs (snapshot_id, attempt);
      `);
    });
  }

  // ---- reading ----

  getState(): SessionState {
    this.reapStale();
    const messages = this.sql<MessageRow>("SELECT id, role, kind, content, status FROM messages ORDER BY id").toArray();
    const run = this.sql<RunRow>("SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT 1").toArray()[0];
    return { messages, run: run ? toView(run) : null };
  }

  getRun(runId: string): RunView | null {
    this.reapStale();
    const row = this.sql<RunRow>("SELECT * FROM runs WHERE id = ?", runId).toArray()[0];
    return row ? toView(row) : null;
  }

  /** What the Workflow analyses: the user's messages up to the run's snapshot, oldest first. */
  getEvidence(runId: string): EvidenceRow[] {
    const run = this.sql<RunRow>("SELECT * FROM runs WHERE id = ?", runId).toArray()[0];
    if (!run) return [];
    return this.sql<EvidenceRow>(
      "SELECT id, kind, content FROM messages WHERE role = 'user' AND id <= ? ORDER BY id",
      run.snapshot_id,
    ).toArray();
  }

  // ---- chat ----

  async chat(kind: Kind, content: string): Promise<ChatResult> {
    if (!KINDS.includes(kind)) return { ok: false, status: 400, error: "kind must be 'evidence' or 'question'" };
    if (typeof content !== "string" || !content.trim()) return { ok: false, status: 400, error: "message is empty" };
    if (content.length > LIMITS.messageChars) {
      return { ok: false, status: 413, error: `message is too long (max ${LIMITS.messageChars} characters). Split it or paste the relevant part.` };
    }
    const count = this.sql<{ n: number }>("SELECT COUNT(*) AS n FROM messages").one().n;
    if (count + 2 > LIMITS.maxMessages) {
      return { ok: false, status: 409, error: `This session is full (${LIMITS.maxMessages} messages). Reset it to start a new one.` };
    }
    if (this.inflightSince && Date.now() - this.inflightSince < LIMITS.inflightMs) {
      return { ok: false, status: 409, error: "Wait for the current reply to finish." };
    }

    const epoch = this.epoch; // if the session is reset while the model is working, this reply must be discarded
    const userId = this.addMessage("user", kind, content.trim(), "complete");
    const history = buildChatHistory(
      this.sql<{ role: "user" | "assistant"; kind: Kind | "reply"; content: string }>(
        "SELECT role, kind, content FROM messages ORDER BY id",
      ).toArray(),
      LIMITS.historyBudgetChars,
    );

    this.inflightSince = Date.now();
    let upstream: ReadableStream<Uint8Array>;
    try {
      // Plain text streaming. JSON Mode is deliberately not used here: it cannot be combined with streaming.
      upstream = (await this.env.AI.run(MODEL, {
        messages: [{ role: "system", content: CHAT_SYSTEM }, ...history],
        stream: true,
        max_tokens: LIMITS.chatMaxTokens,
        temperature: 0.3,
      })) as unknown as ReadableStream<Uint8Array>;
    } catch {
      // Nothing was answered, so forget the question too and let the user resend it.
      this.inflightSince = 0;
      this.sql("DELETE FROM messages WHERE id = ?", userId);
      return { ok: false, status: 502, error: "The model is unavailable right now. Try again in a moment." };
    }

    if (epoch !== this.epoch) {
      await upstream.cancel().catch(() => undefined);
      return { ok: false, status: 409, error: "The session was reset. Send your message again." };
    }

    // One copy goes to the browser, the other is read to the end here. If the
    // browser disconnects, the second copy still completes and the reply is saved.
    const [toClient, toMemory] = upstream.tee();
    this.ctx.waitUntil(this.remember(toMemory, epoch));
    return { ok: true, stream: toClient };
  }

  private async remember(stream: ReadableStream<Uint8Array>, epoch: number): Promise<void> {
    const collector = new ReplyCollector();
    const decoder = new TextDecoder();
    let failed = false;
    try {
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        collector.push(decoder.decode(value, { stream: true }));
      }
      collector.flush();
    } catch {
      failed = true; // the upstream stream broke part-way: keep what arrived, marked partial
    } finally {
      if (epoch === this.epoch) this.inflightSince = 0;
    }
    const text = collector.text.trim();
    if (text && epoch === this.epoch) {
      this.addMessage("assistant", "reply", text, failed || !collector.done || collector.truncated ? "partial" : "complete");
    }
  }

  // ---- triage runs ----

  async startTriage(sessionId: string): Promise<TriageStartResult> {
    if (!SESSION_ID.test(sessionId)) return { ok: false, status: 400, error: "bad session" };
    this.reapStale();

    // Everything from here to the INSERT is synchronous SQL (no awaits), so two
    // simultaneous requests cannot both decide to create a run.
    const snapshot = this.sql<{ id: number | null }>("SELECT MAX(id) AS id FROM messages WHERE role = 'user'").one().id;
    const evidence = this.sql<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE kind = 'evidence'").one().n;
    if (!snapshot || evidence === 0) {
      return { ok: false, status: 400, error: "Paste some logs, alerts or a vulnerability report as evidence first." };
    }

    const latest = this.sql<RunRow>("SELECT * FROM runs WHERE snapshot_id = ? ORDER BY attempt DESC LIMIT 1", snapshot).toArray()[0];
    const lastCreated = this.sql<{ t: number | null }>("SELECT MAX(created_at) AS t FROM runs").one().t;
    const decision = decideTriageStart(
      latest ? { status: latest.status, attempt: latest.attempt } : null,
      lastCreated,
      Date.now(),
      LIMITS.triageCooldownMs,
    );

    if (decision.action === "reuse" && latest) return { ok: true, created: false, run: toView(latest) };
    if (decision.action === "wait") {
      return { ok: false, status: 429, error: `Please wait ${decision.seconds}s before starting another analysis.` };
    }
    if (decision.action !== "create") return { ok: false, status: 500, error: "unexpected state" };

    const id = makeRunId(sessionId, snapshot, decision.attempt);
    const createdAt = Date.now();
    this.sql(
      "INSERT INTO runs (id, snapshot_id, attempt, status, created_at) VALUES (?, ?, ?, 'running', ?)",
      id,
      snapshot,
      decision.attempt,
      createdAt,
    );
    const run: RunView = { id, status: "running", createdAt };

    try {
      await this.env.TRIAGE.create({ id, params: { sessionId, runId: id } });
    } catch (e) {
      // The instance already exists: another request got there first. That is fine, the row above tracks it.
      if (isAlreadyExists(e)) return { ok: true, created: false, run };
      this.sql("UPDATE runs SET status = 'failed', error = ? WHERE id = ? AND status = 'running'", "Could not start the analysis. Try again.", id);
      return { ok: false, status: 502, error: "Could not start the analysis. Try again in a moment." };
    }
    return { ok: true, created: true, run };
  }

  /**
   * Called by the Workflow when the report is ready. A run that was already
   * reported as failed (only because it ran past the stale limit) is allowed
   * to finish: a late, valid report is better than a timeout message.
   * Returns false if the run is gone or already done.
   */
  completeRun(runId: string, result: TriageResult): boolean {
    const cursor = this.sql("UPDATE runs SET status = 'done', result = ?, error = NULL WHERE id = ? AND status != 'done'", JSON.stringify(result), runId);
    return cursor.rowsWritten > 0;
  }

  /** Called by the Workflow when it gives up. The message is shown to the user, so keep it plain. */
  failRun(runId: string, error: string): boolean {
    const cursor = this.sql("UPDATE runs SET status = 'failed', error = ? WHERE id = ? AND status = 'running'", error.slice(0, 300), runId);
    return cursor.rowsWritten > 0;
  }

  // ---- housekeeping ----

  /** A run still "running" after runStaleMs is reported as failed, so the UI never waits forever. */
  private reapStale(): void {
    this.sql(
      "UPDATE runs SET status = 'failed', error = ? WHERE status = 'running' AND created_at <= ?",
      STALE_MESSAGE,
      Date.now() - LIMITS.runStaleMs,
    );
  }

  reset(): void {
    this.epoch++;
    this.inflightSince = 0;
    this.sql("DELETE FROM messages");
    this.sql("DELETE FROM runs");
  }

  // ---- small helpers ----

  private sql<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
    return this.ctx.storage.sql.exec<T>(query, ...bindings);
  }

  private addMessage(role: "user" | "assistant", kind: Kind | "reply", content: string, status: "complete" | "partial"): number {
    return this.sql<{ id: number }>(
      "INSERT INTO messages (role, kind, content, status, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
      role,
      kind,
      content,
      status,
      Date.now(),
    ).one().id;
  }
}

function toView(row: RunRow): RunView {
  return {
    id: row.id,
    status: row.status,
    createdAt: row.created_at,
    ...(row.result ? { result: JSON.parse(row.result) as TriageResult } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}
