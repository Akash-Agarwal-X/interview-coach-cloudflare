import { describe, expect, it, vi } from "vitest";

// review.ts imports the Workers runtime; the helpers under test don't need it.
vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {}, DurableObject: class {} }));
const { parseJson, clampScore, replyText } = await import("./review");

describe("parseJson", () => {
  it("reads plain JSON", () => expect(parseJson('{"score": 7}')).toEqual({ score: 7 }));
  it("finds JSON inside prose and code fences", () =>
    expect(parseJson('Sure! ```json\n{"score": 8, "strengths": ["clear"]}\n``` hope it helps')).toEqual({ score: 8, strengths: ["clear"] }));
  it("returns null when there is none", () => {
    expect(parseJson("no json here")).toBeNull();
    expect(parseJson("{broken")).toBeNull();
  });
});

describe("clampScore", () => {
  it("keeps 1-10 and rounds", () => {
    expect(clampScore(7.6)).toBe(8);
    expect(clampScore("9")).toBe(9);
  });
  it("clamps and defaults", () => {
    expect(clampScore(42)).toBe(10);
    expect(clampScore(-3)).toBe(1);
    expect(clampScore("great")).toBe(5);
  });
});

describe("replyText", () => {
  it("trims a string reply", () => expect(replyText("  hi \n")).toBe("hi"));
  it("turns an already-parsed JSON reply back into text that parseJson reads", () => {
    const text = replyText({ score: 6, strengths: ["clear"], improvements: [] });
    expect(parseJson(text)).toEqual({ score: 6, strengths: ["clear"], improvements: [] });
  });
  it("is empty for nothing", () => expect(replyText(undefined)).toBe(""));
});
