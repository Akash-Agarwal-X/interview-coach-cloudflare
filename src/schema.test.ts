import { describe, expect, it } from "vitest";
import {
  ASSESSMENT_SCHEMA,
  CAUSES_SCHEMA,
  CHARS_PER_TOKEN,
  CHECKLIST_SCHEMA,
  CONTEXT_TOKENS,
  DAILY_NEURONS,
  LIMITS,
  SUMMARY_SCHEMA,
  SchemaError,
  assemble,
  estimateNeurons,
  isJsonModeError,
  parseModelJson,
  validateAssessment,
  validateCauses,
  validateChecklist,
  validateSummary,
} from "./schema";

describe("parseModelJson", () => {
  it("accepts an already-parsed object (Workers AI JSON Mode can return one)", () => {
    expect(parseModelJson({ a: 1 })).toEqual({ a: 1 });
  });
  it("parses a string, including JSON wrapped in prose or code fences", () => {
    expect(parseModelJson('{"a": 1}')).toEqual({ a: 1 });
    expect(parseModelJson('Sure!\n```json\n{"a": 2}\n```')).toEqual({ a: 2 });
  });
  it("throws SchemaError for anything else", () => {
    for (const bad of ["no json", "{broken", "", undefined, null, 42]) {
      expect(() => parseModelJson(bad)).toThrow(SchemaError);
    }
  });
});

describe("isJsonModeError", () => {
  it("recognises Workers AI's JSON Mode failure, with either apostrophe style", () => {
    expect(isJsonModeError(new Error("5006: JSON Mode couldn't be met"))).toBe(true);
    expect(isJsonModeError(new Error("JSON Mode couldnt be met"))).toBe(true);
    expect(isJsonModeError("InferenceUpstreamError: JSON Mode couldn't be met")).toBe(true);
  });
  it("ignores other errors", () => {
    expect(isJsonModeError(new Error("rate limited"))).toBe(false);
    expect(isJsonModeError(undefined)).toBe(false);
  });
});

describe("validators", () => {
  const summary = { title: " DB outage ", summary: "Primary failed.", impact: "Checkout down.", key_facts: ["At 12:01 the db timed out", "  ", 7] };

  it("validateSummary trims, drops non-strings and blanks, and caps lengths", () => {
    expect(validateSummary(summary)).toEqual({ title: "DB outage", summary: "Primary failed.", impact: "Checkout down.", keyFacts: ["At 12:01 the db timed out"] });
    const long = validateSummary({ ...summary, title: "x".repeat(500) });
    expect(long.title).toHaveLength(120);
  });
  it("validateSummary drops fragments (seen live: ':401', a bare timestamp) and keeps sentences", () => {
    const v = validateSummary({ ...summary, key_facts: ["2026-12-18T10:00:01Z", ":auth-svc", ":401", "auth-svc returned 401 for user admin", "max=20"] });
    expect(v.keyFacts).toEqual(["auth-svc returned 401 for user admin"]);
    expect(() => validateSummary({ ...summary, key_facts: ["2026-12-18T10:00:01Z", ":401"] })).toThrow(SchemaError);
  });
  it("validateSummary rejects missing fields and empty facts", () => {
    expect(() => validateSummary({ ...summary, title: "" })).toThrow(SchemaError);
    expect(() => validateSummary({ ...summary, key_facts: [] })).toThrow(SchemaError);
    expect(() => validateSummary({ ...summary, key_facts: "oops" })).toThrow(SchemaError);
    expect(() => validateSummary([])).toThrow(SchemaError);
    expect(() => validateSummary(null)).toThrow(SchemaError);
  });

  it("validateAssessment normalises case and enforces the enums", () => {
    expect(validateAssessment({ severity: "HIGH", confidence: " Medium ", rationale: "Because." })).toEqual({
      severity: "high",
      confidence: "medium",
      rationale: "Because.",
    });
    expect(() => validateAssessment({ severity: "urgent", confidence: "high", rationale: "x" })).toThrow(SchemaError);
    expect(() => validateAssessment({ severity: "low", confidence: "certain", rationale: "x" })).toThrow(SchemaError);
    expect(() => validateAssessment({ severity: "low", confidence: "low", rationale: "" })).toThrow(SchemaError);
  });

  it("validateCauses allows empty lists but caps the length of each", () => {
    expect(validateCauses({ security_causes: [], reliability_causes: [] })).toEqual({ security: [], reliability: [] });
    const many = Array.from({ length: 12 }, (_, i) => `cause ${i}`);
    expect(validateCauses({ security_causes: many, reliability_causes: [] }).security).toHaveLength(5);
    expect(() => validateCauses({ security_causes: "x", reliability_causes: [] })).toThrow(SchemaError);
  });

  it("validateChecklist needs at least one action overall", () => {
    expect(validateChecklist({ p0: ["Rotate the key"], p1: [], p2: [], p3: [] }).p0).toEqual(["Rotate the key"]);
    expect(() => validateChecklist({ p0: [], p1: [], p2: [], p3: [] })).toThrow(SchemaError);
    expect(() => validateChecklist({ p0: ["a"] })).toThrow(SchemaError);
  });
});

describe("assemble", () => {
  it("builds one flat report and only includes a notice when there is one", () => {
    const s = validateSummary({ title: "T", summary: "S", impact: "I", key_facts: ["The service failed at noon"] });
    const a = validateAssessment({ severity: "low", confidence: "high", rationale: "r" });
    const c = validateCauses({ security_causes: ["s"], reliability_causes: [] });
    const k = validateChecklist({ p0: ["a"], p1: [], p2: [], p3: [] });
    const r = assemble(s, a, c, k, undefined, "2026-01-01T00:00:00.000Z");
    expect(r).not.toHaveProperty("notice");
    expect(r).toMatchObject({ title: "T", severity: "low", securityCauses: ["s"], p0: ["a"], generatedAt: "2026-01-01T00:00:00.000Z" });
    expect(assemble(s, a, c, k, "older messages left out", "x").notice).toBe("older messages left out");
  });
});

describe("JSON schemas sent to the model", () => {
  const all = { SUMMARY_SCHEMA, ASSESSMENT_SCHEMA, CAUSES_SCHEMA, CHECKLIST_SCHEMA };
  it.each(Object.entries(all))("%s is flat: every property is a string, an enum string or a list of strings", (_name, schema) => {
    expect(schema.type).toBe("object");
    for (const prop of Object.values(schema.properties) as { type: string; items?: { type: string } }[]) {
      expect(["string", "array"]).toContain(prop.type);
      if (prop.type === "array") expect(prop.items).toEqual({ type: "string" });
    }
    expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort());
  });
});

describe("budget (see the maths in schema.ts)", () => {
  const perCallInputTokens = (extraChars: number) => Math.ceil((LIMITS.evidenceBudgetChars + extraChars) / CHARS_PER_TOKEN);
  // The system prompt plus the earlier steps' outputs, generously rounded up in characters.
  const overhead = [800, 2_000, 3_200, 4_400];
  const outputs = [LIMITS.stepMaxTokens.summary, LIMITS.stepMaxTokens.severity, LIMITS.stepMaxTokens.causes, LIMITS.stepMaxTokens.checklist];

  it("keeps every triage call far inside the 24,000-token context", () => {
    overhead.forEach((extra, i) => {
      expect(perCallInputTokens(extra) + (outputs[i] ?? 0)).toBeLessThan(CONTEXT_TOKENS / 2);
    });
  });

  it("keeps a whole triage run's worst case near 1,000 Neurons, so about ten runs fit in a day", () => {
    const run = overhead.reduce((sum, extra, i) => sum + estimateNeurons(perCallInputTokens(extra), outputs[i] ?? 0), 0);
    expect(run).toBeLessThan(1_100);
    expect(Math.floor(DAILY_NEURONS / run)).toBeGreaterThanOrEqual(9);
  });

  it("keeps a chat turn cheap", () => {
    const turn = estimateNeurons(Math.ceil((LIMITS.historyBudgetChars + 1_200) / CHARS_PER_TOKEN), LIMITS.chatMaxTokens);
    expect(turn).toBeLessThan(200);
  });

  it("lets a single message fit inside the evidence budget", () => {
    expect(LIMITS.messageChars).toBeLessThanOrEqual(LIMITS.evidenceBudgetChars);
  });

  it("matches the published per-token prices", () => {
    expect(estimateNeurons(1_000_000, 0)).toBe(26_668);
    expect(estimateNeurons(0, 1_000_000)).toBe(204_805);
  });
});
