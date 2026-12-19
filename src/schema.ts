/**
 * Shared types, limits and the structured-output contract.
 *
 * BUDGET MATHS. Workers AI free quota: 10,000 Neurons/day. This model costs
 * about 26,668 Neurons per 1M input tokens and 204,805 per 1M output tokens,
 * and has a 24,000-token context window. Token counts are estimated at 2
 * characters per token, which is pessimistic for logs (real text is nearer
 * 3-4), so the real cost is lower than the worst case shown here:
 *
 *   - A triage run is 4 model calls. Each sends <= 10,000 characters of
 *     evidence (<= 5,000 tokens) plus a short system prompt and the earlier
 *     steps' short outputs, and the four calls may produce <= 1,700 output
 *     tokens in total. Worst case is about 1,020 Neurons, so roughly 9 runs
 *     a day fit in the free quota (more with realistic token counts).
 *   - A chat turn sends <= 8,000 characters of history and produces <= 350
 *     tokens: about 190 Neurons worst case.
 *   - No single call comes close to the 24,000-token window.
 *
 * The numbers are tested in schema.test.ts, so changing a limit below that
 * breaks the budget fails a test instead of silently overspending.
 */
export const NEURONS_PER_M_INPUT = 26_668;
export const NEURONS_PER_M_OUTPUT = 204_805;
export const CONTEXT_TOKENS = 24_000;
export const DAILY_NEURONS = 10_000;
/** Pessimistic characters-per-token used for budgeting. */
export const CHARS_PER_TOKEN = 2;

export function estimateNeurons(inputTokens: number, outputTokens: number): number {
  return (inputTokens * NEURONS_PER_M_INPUT + outputTokens * NEURONS_PER_M_OUTPUT) / 1_000_000;
}

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast" as const;

export const LIMITS = {
  /** One pasted message, in characters. Over this is rejected (never silently cut). */
  messageChars: 8_000,
  /** Messages kept in one session. */
  maxMessages: 40,
  /** Evidence text sent to the model per triage step. Older messages are dropped first, with a notice. */
  evidenceBudgetChars: 10_000,
  /** Conversation history sent with each chat turn. */
  historyBudgetChars: 8_000,
  chatMaxTokens: 350,
  stepMaxTokens: { summary: 350, severity: 250, causes: 500, checklist: 600 },
  /** Minimum gap between starting two *different* analyses in one session. */
  triageCooldownMs: 60_000,
  /** A run that has been "running" this long is reported as failed. */
  runStaleMs: 5 * 60_000,
  /** A chat reply that has been "in flight" this long no longer blocks the next one. */
  inflightMs: 90_000,
} as const;

export type Kind = "evidence" | "question";
export const KINDS: readonly Kind[] = ["evidence", "question"];

export type StoredMessage = {
  id: number;
  role: "user" | "assistant";
  /** What the user marked it as; assistant replies are "reply". */
  kind: Kind | "reply";
  content: string;
  status: "complete" | "partial";
};

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const CONFIDENCES = ["high", "medium", "low"] as const;
export type Confidence = (typeof CONFIDENCES)[number];

export type Summary = { title: string; summary: string; impact: string; keyFacts: string[] };
export type Assessment = { severity: Severity; confidence: Confidence; rationale: string };
export type Causes = { security: string[]; reliability: string[] };
export type Checklist = { p0: string[]; p1: string[]; p2: string[]; p3: string[] };

/** The finished report. Flat on purpose: easy for the model to produce and easy to render. */
export type TriageResult = {
  title: string;
  summary: string;
  impact: string;
  keyFacts: string[];
  severity: Severity;
  confidence: Confidence;
  severityRationale: string;
  securityCauses: string[];
  reliabilityCauses: string[];
  p0: string[];
  p1: string[];
  p2: string[];
  p3: string[];
  notice?: string;
  generatedAt: string;
};

export type RunView = {
  id: string;
  status: "running" | "done" | "failed";
  result?: TriageResult;
  error?: string;
  createdAt: number;
};

export type TriageParams = { sessionId: string; runId: string };

// ---- JSON schemas sent to Workers AI (JSON Mode). Flat: no nested objects. ----

const strings = { type: "array", items: { type: "string" } };

export const SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    summary: { type: "string" },
    impact: { type: "string" },
    key_facts: strings,
  },
  required: ["title", "summary", "impact", "key_facts"],
};

export const ASSESSMENT_SCHEMA = {
  type: "object",
  properties: {
    severity: { type: "string", enum: [...SEVERITIES] },
    confidence: { type: "string", enum: [...CONFIDENCES] },
    rationale: { type: "string" },
  },
  required: ["severity", "confidence", "rationale"],
};

export const CAUSES_SCHEMA = {
  type: "object",
  properties: { security_causes: strings, reliability_causes: strings },
  required: ["security_causes", "reliability_causes"],
};

export const CHECKLIST_SCHEMA = {
  type: "object",
  properties: { p0: strings, p1: strings, p2: strings, p3: strings },
  required: ["p0", "p1", "p2", "p3"],
};

// ---- Validation: never trust the model's JSON, even in JSON Mode ----

export class SchemaError extends Error {}

/** Workers AI may return the reply as a string, or as an already-parsed object in JSON Mode. */
export function parseModelJson(raw: unknown): unknown {
  if (raw !== null && typeof raw === "object") return raw;
  if (typeof raw !== "string") throw new SchemaError("the model returned no JSON");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new SchemaError("the model reply was not JSON");
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    throw new SchemaError("the model reply was not valid JSON");
  }
}

/** Workers AI fails with this when it cannot satisfy the requested JSON schema. */
export function isJsonModeError(e: unknown): boolean {
  return /JSON Mode couldn'?t be met/i.test(e instanceof Error ? e.message : String(e));
}

function record(x: unknown): Record<string, unknown> {
  if (x === null || typeof x !== "object" || Array.isArray(x)) throw new SchemaError("expected a JSON object");
  return x as Record<string, unknown>;
}

function text(v: unknown, field: string, max = 600): string {
  if (typeof v !== "string" || !v.trim()) throw new SchemaError(`${field} must be a non-empty string`);
  return v.trim().slice(0, max);
}

function list(v: unknown, field: string, maxItems = 5): string[] {
  if (!Array.isArray(v)) throw new SchemaError(`${field} must be a list`);
  return v
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim().slice(0, 400))
    .slice(0, maxItems);
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], field: string): T {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (!(allowed as readonly string[]).includes(s)) throw new SchemaError(`${field} must be one of ${allowed.join(", ")}`);
  return s as T;
}

export function validateSummary(x: unknown): Summary {
  const r = record(x);
  // Drop fragments such as ":401" or a bare timestamp: a fact is a sentence of at least four words.
  const keyFacts = list(r.key_facts, "key_facts", 6).filter((f) => f.split(/\s+/).length >= 4);
  if (!keyFacts.length) throw new SchemaError("key_facts has no complete sentence");
  return { title: text(r.title, "title", 120), summary: text(r.summary, "summary", 900), impact: text(r.impact, "impact", 400), keyFacts };
}

export function validateAssessment(x: unknown): Assessment {
  const r = record(x);
  return {
    severity: oneOf(r.severity, SEVERITIES, "severity"),
    confidence: oneOf(r.confidence, CONFIDENCES, "confidence"),
    rationale: text(r.rationale, "rationale", 500),
  };
}

export function validateCauses(x: unknown): Causes {
  const r = record(x);
  return { security: list(r.security_causes, "security_causes"), reliability: list(r.reliability_causes, "reliability_causes") };
}

export function validateChecklist(x: unknown): Checklist {
  const r = record(x);
  const out = { p0: list(r.p0, "p0"), p1: list(r.p1, "p1"), p2: list(r.p2, "p2"), p3: list(r.p3, "p3") };
  if (!out.p0.length && !out.p1.length && !out.p2.length && !out.p3.length) throw new SchemaError("the checklist is empty");
  return out;
}

export function assemble(
  s: Summary,
  a: Assessment,
  c: Causes,
  k: Checklist,
  notice: string | undefined,
  generatedAt: string,
): TriageResult {
  return {
    title: s.title,
    summary: s.summary,
    impact: s.impact,
    keyFacts: s.keyFacts,
    severity: a.severity,
    confidence: a.confidence,
    severityRationale: a.rationale,
    securityCauses: c.security,
    reliabilityCauses: c.reliability,
    ...k,
    ...(notice ? { notice } : {}),
    generatedAt,
  };
}
