import { describe, expect, it } from "vitest";
import { LIMITS } from "./schema";
import { MAX_RUN_ID, ReplyCollector, SESSION_ID, decideTriageStart, isAlreadyExists, isRunId, makeRunId } from "./runs";

const SID = "0123456789abcdef0123456789abcdef";

describe("makeRunId / isRunId", () => {
  it("builds <session>-<snapshot>-<attempt> and stays well under the 100-character limit", () => {
    const id = makeRunId(SID, 7, 2);
    expect(id).toBe(`${SID}-7-2`);
    expect(isRunId(id)).toBe(true);
    // Even absurdly large counters (cap is 40 messages, a handful of attempts) fit.
    expect(makeRunId(SID, 999_999_999_999_999, 99_999).length).toBeLessThanOrEqual(MAX_RUN_ID);
  });
  it("is deterministic: the same snapshot and attempt always give the same id", () => {
    expect(makeRunId(SID, 3, 1)).toBe(makeRunId(SID, 3, 1));
    expect(makeRunId(SID, 3, 1)).not.toBe(makeRunId(SID, 3, 2));
    expect(makeRunId(SID, 3, 1)).not.toBe(makeRunId(SID, 4, 1));
  });
  it("refuses bad parts", () => {
    expect(() => makeRunId("short", 1, 1)).toThrow();
    expect(() => makeRunId(SID, 0, 1)).toThrow();
    expect(() => makeRunId(SID, 1, 0)).toThrow();
    expect(() => makeRunId(SID, 1.5, 1)).toThrow();
    expect(() => makeRunId(SID.toUpperCase(), 1, 1)).toThrow();
  });
  it("isRunId rejects junk from a URL", () => {
    for (const bad of ["", "abc", `${SID}-0-1`, `${SID}-1-0`, `${SID}-1`, `../${SID}-1-1`, `${SID}-1-1 `, "x".repeat(101)]) {
      expect(isRunId(bad)).toBe(false);
    }
  });
});

describe("SESSION_ID", () => {
  it("is 32 lowercase hex characters", () => {
    expect(SESSION_ID.test(SID)).toBe(true);
    expect(SESSION_ID.test(SID + "0")).toBe(false);
    expect(SESSION_ID.test("G".repeat(32))).toBe(false);
  });
});

describe("isAlreadyExists", () => {
  it("matches the Workflows duplicate-instance error by its message", () => {
    expect(isAlreadyExists(new Error("instance.already_exists"))).toBe(false); // needs the parenthesised code
    expect(isAlreadyExists(new Error("Failed to create: (instance.already_exists) with that id"))).toBe(true);
    expect(isAlreadyExists("(instance.already_exists)")).toBe(true);
  });
  it("does not treat other errors as duplicates", () => {
    expect(isAlreadyExists(new Error("quota exceeded"))).toBe(false);
    expect(isAlreadyExists(undefined)).toBe(false);
  });
});

describe("decideTriageStart", () => {
  const cooldown = LIMITS.triageCooldownMs;
  const now = 1_000_000;

  it("creates attempt 1 for a first run", () => {
    expect(decideTriageStart(null, null, now, cooldown)).toEqual({ action: "create", attempt: 1 });
  });
  it("reuses a running or finished run for the same snapshot (no duplicate trigger)", () => {
    expect(decideTriageStart({ status: "running", attempt: 1 }, now - 1_000, now, cooldown)).toEqual({ action: "reuse" });
    expect(decideTriageStart({ status: "done", attempt: 2 }, now - 1_000, now, cooldown)).toEqual({ action: "reuse" });
  });
  it("reuses even inside the cooldown (a double click must not be an error)", () => {
    expect(decideTriageStart({ status: "running", attempt: 1 }, now - 5, now, cooldown).action).toBe("reuse");
  });
  it("allows a retry after a failure as the next attempt, once the cooldown is over", () => {
    expect(decideTriageStart({ status: "failed", attempt: 1 }, now - cooldown, now, cooldown)).toEqual({ action: "create", attempt: 2 });
    expect(decideTriageStart({ status: "failed", attempt: 4 }, now - cooldown - 1, now, cooldown)).toEqual({ action: "create", attempt: 5 });
  });
  it("makes a new run wait out the cooldown, and says for how long", () => {
    expect(decideTriageStart({ status: "failed", attempt: 1 }, now - 20_000, now, cooldown)).toEqual({ action: "wait", seconds: 40 });
    expect(decideTriageStart(null, now - 59_999, now, cooldown)).toEqual({ action: "wait", seconds: 1 });
  });
});

describe("ReplyCollector", () => {
  const sse = (...pieces: string[]) => pieces.map((p) => `data: ${JSON.stringify({ response: p })}\n\n`).join("");

  it("joins the pieces of a streamed reply and notes when it is complete", () => {
    const c = new ReplyCollector();
    c.push(sse("Hel", "lo") + "data: [DONE]\n\n");
    expect(c.text).toBe("Hello");
    expect(c.done).toBe(true);
  });
  it("copes with chunks that split a line anywhere", () => {
    const whole = sse("alpha ", "beta ", "gamma") + "data: [DONE]\n\n";
    for (let cut = 1; cut < whole.length; cut += 7) {
      const c = new ReplyCollector();
      c.push(whole.slice(0, cut));
      c.push(whole.slice(cut));
      expect(c.text).toBe("alpha beta gamma");
      expect(c.done).toBe(true);
    }
  });
  it("is not done when the stream ends early (the saved reply will be marked partial)", () => {
    const c = new ReplyCollector();
    c.push(sse("part"));
    c.flush();
    expect(c.text).toBe("part");
    expect(c.done).toBe(false);
  });
  it("flush handles a final line without a newline", () => {
    const c = new ReplyCollector();
    c.push('data: {"response":"end"}');
    expect(c.text).toBe("");
    c.flush();
    expect(c.text).toBe("end");
  });
  it("ignores junk lines, comments, non-string pieces and usage stats", () => {
    const c = new ReplyCollector();
    c.push(": keep-alive\n\ndata: not json\n\ndata: {\"response\": 5}\n\ndata: {\"usage\":{\"x\":1}}\n\n" + sse("ok"));
    expect(c.text).toBe("ok");
  });
});
