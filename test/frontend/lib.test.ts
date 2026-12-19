import { describe, expect, it } from "vitest";
import { SseParser, countLabel, errorText, severityClass, suggestKind } from "../../public/lib.js";

describe("suggestKind", () => {
  it("calls short single-line text a question", () => {
    expect(suggestKind("why did the pool run out?")).toBe("question");
    expect(suggestKind("")).toBe("question");
  });
  it("calls long text evidence", () => {
    expect(suggestKind("x".repeat(201))).toBe("evidence");
    expect(suggestKind("x".repeat(200))).toBe("question");
  });
  it("calls multi-line text evidence, whatever the line endings", () => {
    expect(suggestKind("a\nb\nc\nd")).toBe("evidence");
    expect(suggestKind("a\r\nb\r\nc\r\nd")).toBe("evidence");
    expect(suggestKind("a\nb\nc")).toBe("question");
  });
});

describe("SseParser", () => {
  const sse = (...p: string[]) => p.map((x) => `data: ${JSON.stringify({ response: x })}\n\n`).join("");
  it("returns the pieces and notes completion", () => {
    const p = new SseParser();
    expect(p.push(sse("Hel", "lo") + "data: [DONE]\n\n")).toEqual(["Hel", "lo"]);
    expect(p.done).toBe(true);
  });
  it("copes with a line split across chunks at any point", () => {
    const whole = sse("alpha ", "beta") + "data: [DONE]\n\n";
    for (let cut = 1; cut < whole.length; cut += 5) {
      const p = new SseParser();
      const got = [...p.push(whole.slice(0, cut)), ...p.push(whole.slice(cut))];
      expect(got.join("")).toBe("alpha beta");
      expect(p.done).toBe(true);
    }
  });
  it("is not done if the stream stops early, and flush reads a last unterminated line", () => {
    const p = new SseParser();
    expect(p.push(sse("part") + 'data: {"response":"tail"}')).toEqual(["part"]);
    expect(p.flush()).toEqual(["tail"]);
    expect(p.done).toBe(false);
  });
  it("ignores junk", () => {
    const p = new SseParser();
    expect(p.push(': ping\n\ndata: nope\n\ndata: {"response": 3}\n\n' + sse("ok"))).toEqual(["ok"]);
  });
});

describe("severityClass", () => {
  it("passes known severities and maps anything else to info (so the server can't inject a class)", () => {
    for (const s of ["critical", "high", "medium", "low", "info"]) expect(severityClass(s)).toBe(s);
    for (const s of ["urgent", "", "high evil", undefined, null, 5]) expect(severityClass(s)).toBe("info");
  });
});

describe("errorText", () => {
  it("prefers the server's message", () => {
    expect(errorText(429, "Wait 40s.")).toBe("Wait 40s.");
  });
  it("falls back by status", () => {
    expect(errorText(0, null)).toMatch(/Can't reach the server/);
    expect(errorText(401, undefined)).toMatch(/session expired/);
    expect(errorText(403, "")).toMatch(/blocked/);
    expect(errorText(413, null)).toMatch(/too large/);
    expect(errorText(429, null)).toMatch(/Too many/);
    expect(errorText(502, null)).toMatch(/server/);
    expect(errorText(418, null)).toMatch(/didn't work/);
  });
});

describe("countLabel", () => {
  it("formats with separators", () => {
    expect(countLabel(1234, 8000)).toBe("1,234 / 8,000");
  });
});
