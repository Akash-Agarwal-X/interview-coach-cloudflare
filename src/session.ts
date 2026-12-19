import { DurableObject } from "cloudflare:workers";
import { MODEL, type Env, type Message, type Review } from "./types";

const COACH_PROMPT = `You are a friendly, sharp mock-interview coach for software engineers.
Ask ONE question at a time (behavioural, coding or system design, depending on what the
candidate asks for). After each answer, give two or three lines of concrete feedback, then
ask the next question. Keep replies short. Never invent facts about the candidate: use only
what they told you earlier in this conversation.`;

/**
 * One Durable Object per practice session. It is the session's memory: the
 * whole conversation and the final review live in its SQLite storage, so a
 * page refresh (or a different tab) picks the session up where it was.
 */
export class CoachSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          role TEXT NOT NULL,
          content TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS review (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL);
      `);
    });
  }

  /** The conversation so far, oldest first (RPC: called by the Worker and the Workflow). */
  getTranscript(): Message[] {
    return this.ctx.storage.sql
      .exec<{ role: Message["role"]; content: string }>("SELECT role, content FROM messages ORDER BY id")
      .toArray();
  }

  getReview(): Review | null {
    const row = this.ctx.storage.sql.exec<{ json: string }>("SELECT json FROM review WHERE id = 1").toArray()[0];
    return row ? (JSON.parse(row.json) as Review) : null;
  }

  saveReview(review: Review): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO review (id, json) VALUES (1, ?)", JSON.stringify(review));
  }

  private add(role: Message["role"], content: string) {
    this.ctx.storage.sql.exec("INSERT INTO messages (role, content) VALUES (?, ?)", role, content);
  }

  /**
   * Adds the user's message, streams the model's reply back as server-sent
   * events, and stores the finished reply once the stream ends.
   */
  async chat(userText: string): Promise<ReadableStream<Uint8Array>> {
    this.add("user", userText);
    // Keep the prompt bounded: the latest 30 turns are plenty for a coaching chat.
    const history = this.getTranscript().slice(-30);
    const stream = (await this.env.AI.run(MODEL, {
      messages: [{ role: "system", content: COACH_PROMPT }, ...history],
      stream: true,
      max_tokens: 400,
    })) as ReadableStream<Uint8Array>;

    const [toClient, toMemory] = stream.tee();
    this.ctx.waitUntil(this.remember(toMemory));
    return toClient;
  }

  /** Reads the SSE stream the model produced and saves the full reply. */
  private async remember(stream: ReadableStream<Uint8Array>) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let reply = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        try {
          reply += (JSON.parse(line.slice(6)) as { response?: string }).response ?? "";
        } catch {
          // a partial or non-JSON line: skip it
        }
      }
    }
    if (reply.trim()) this.add("assistant", reply);
  }

  /** Starts over: forget the conversation and the review. */
  reset(): void {
    this.ctx.storage.sql.exec("DELETE FROM messages; DELETE FROM review;");
  }
}
