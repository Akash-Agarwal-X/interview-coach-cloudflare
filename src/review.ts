import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { MODEL, type Env, type Message, type Review, type ReviewParams } from "./types";

async function ask(env: Env, system: string, transcript: string, max = 500): Promise<string> {
  const out = (await env.AI.run(MODEL, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: transcript },
    ],
    max_tokens: max,
  })) as { response?: unknown };
  return replyText(out.response);
}

/**
 * Workers AI normally returns the reply as a string, but when the model's
 * answer is valid JSON it can hand back the parsed object instead.
 */
export function replyText(response: unknown): string {
  if (typeof response === "string") return response.trim();
  if (response == null) return "";
  return JSON.stringify(response);
}

/** Pulls the first {...} block out of a model reply, which may wrap JSON in prose. */
export function parseJson<T>(text: string): T | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

export function clampScore(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  return Number.isFinite(v) ? Math.min(10, Math.max(1, Math.round(v))) : 5;
}

/**
 * When a practice session ends, this Workflow reviews it in durable steps:
 * load the transcript, write a summary, score it, then save the result back
 * into the session's Durable Object. Each step is retried on its own, so a
 * model hiccup in step 3 never repeats steps 1 and 2.
 */
export class SessionReview extends WorkflowEntrypoint<Env, ReviewParams> {
  async run(event: WorkflowEvent<ReviewParams>, step: WorkflowStep) {
    const stub = this.env.SESSION.get(this.env.SESSION.idFromName(event.payload.sessionId));

    const transcript = await step.do("load transcript", async () => {
      const messages = (await stub.getTranscript()) as Message[];
      if (messages.length < 2) throw new Error("nothing to review yet");
      return messages.map((m) => `${m.role === "user" ? "Candidate" : "Coach"}: ${m.content}`).join("\n");
    });

    const summary = await step.do(
      "summarize",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" },
      () => ask(this.env, "Summarize this mock interview in 3 sentences. Use only what is in the transcript.", transcript, 250),
    );

    const scored = await step.do(
      "score",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" },
      async () => {
        const raw = await ask(
          this.env,
          `You review mock interviews. Reply with ONLY JSON: {"score": 1-10, "strengths": [up to 3 short strings], "improvements": [up to 3 short strings]}. Use only what is in the transcript.`,
          transcript,
        );
        const parsed = parseJson<{ score: unknown; strengths: unknown; improvements: unknown }>(raw);
        if (!parsed) throw new Error("the model did not return JSON"); // retried by the step
        const list = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, 3) : []);
        return { score: clampScore(parsed.score), strengths: list(parsed.strengths), improvements: list(parsed.improvements) };
      },
    );

    const review: Review = { summary, ...scored };
    await step.do("save review", async () => {
      await stub.saveReview(review);
    });
    return review;
  }
}
