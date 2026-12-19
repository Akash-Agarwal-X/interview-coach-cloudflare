import type { TriageParams } from "./schema";
import type { TriageSession } from "./session";

export interface Env {
  AI: Ai;
  SESSION: DurableObjectNamespace<TriageSession>;
  TRIAGE: Workflow<TriageParams>;
  /** Coarse per-IP edge guards. The strict limits live in the Durable Object. */
  CHAT_LIMIT: RateLimit;
  TRIAGE_LIMIT: RateLimit;
}
