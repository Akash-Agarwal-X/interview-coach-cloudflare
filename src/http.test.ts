import { describe, expect, it } from "vitest";
import {
  MAX_BODY_BYTES,
  SECURITY_HEADERS,
  clientIp,
  getSessionId,
  isJsonContentType,
  isSameOrigin,
  isStateChanging,
  newSessionId,
  parseChatBody,
  readBodyText,
  sessionCookie,
} from "./http";
import { SESSION_ID } from "./runs";
import { LIMITS } from "./schema";

const SID = "0123456789abcdef0123456789abcdef";
const url = new URL("https://triage.example.com/api/session");
const h = (init: Record<string, string>) => new Headers(init);

describe("SECURITY_HEADERS", () => {
  it("has the three required headers", () => {
    expect(SECURITY_HEADERS).toEqual({
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    });
  });
});

describe("isStateChanging", () => {
  it("treats everything but GET/HEAD/OPTIONS as state-changing, DELETE included", () => {
    for (const m of ["POST", "DELETE", "PUT", "PATCH", "post"]) expect(isStateChanging(m)).toBe(true);
    for (const m of ["GET", "HEAD", "OPTIONS", "get"]) expect(isStateChanging(m)).toBe(false);
  });
});

describe("isSameOrigin", () => {
  it("accepts a matching Origin and rejects any other", () => {
    expect(isSameOrigin(h({ origin: "https://triage.example.com" }), url)).toBe(true);
    expect(isSameOrigin(h({ origin: "https://evil.example.net" }), url)).toBe(false);
    expect(isSameOrigin(h({ origin: "http://triage.example.com" }), url)).toBe(false); // scheme differs
    expect(isSameOrigin(h({ origin: "https://triage.example.com:8443" }), url)).toBe(false); // port differs
    expect(isSameOrigin(h({ origin: "https://triage.example.com.evil.net" }), url)).toBe(false);
    expect(isSameOrigin(h({ origin: "null" }), url)).toBe(false); // sandboxed iframes, redirects
  });
  it("falls back to Sec-Fetch-Site, which must be same-origin", () => {
    expect(isSameOrigin(h({ "sec-fetch-site": "same-origin" }), url)).toBe(true);
    for (const v of ["cross-site", "same-site", "none"]) expect(isSameOrigin(h({ "sec-fetch-site": v }), url)).toBe(false);
  });
  it("trusts Origin over Sec-Fetch-Site when both are present", () => {
    expect(isSameOrigin(h({ origin: "https://evil.example.net", "sec-fetch-site": "same-origin" }), url)).toBe(false);
  });
  it("allows a client that sends neither (not a browser, so no cookie to ride on)", () => {
    expect(isSameOrigin(h({}), url)).toBe(true);
  });
});

describe("getSessionId", () => {
  it("reads the sid cookie among others", () => {
    expect(getSessionId(`theme=dark; sid=${SID}; other=1`)).toBe(SID);
    expect(getSessionId(`sid=${SID}`)).toBe(SID);
    expect(getSessionId(`  sid = ${SID}  `)).toBe(SID);
  });
  it("returns null when there is no usable session cookie", () => {
    expect(getSessionId(null)).toBeNull();
    expect(getSessionId("")).toBeNull();
    expect(getSessionId("theme=dark")).toBeNull();
    expect(getSessionId("xsid=" + SID)).toBeNull();
    expect(getSessionId(`sid=${SID.toUpperCase()}`)).toBeNull();
    expect(getSessionId("sid=short")).toBeNull();
    expect(getSessionId(`sid=${SID}extra`)).toBeNull();
    expect(getSessionId("sid=../../etc/passwd")).toBeNull();
  });
  it("refuses ambiguity: duplicate sid cookies that disagree, or one that is bad", () => {
    const other = "f".repeat(32);
    expect(getSessionId(`sid=${SID}; sid=${other}`)).toBeNull();
    expect(getSessionId(`sid=${SID}; sid=bad`)).toBeNull();
    expect(getSessionId(`sid=${SID}; sid=${SID}`)).toBe(SID);
  });
});

describe("newSessionId", () => {
  it("makes valid, different ids", () => {
    const a = newSessionId();
    const b = newSessionId();
    expect(SESSION_ID.test(a)).toBe(true);
    expect(a).not.toBe(b);
  });
});

describe("sessionCookie", () => {
  it("is HttpOnly, SameSite=Strict, site-wide and expires", () => {
    const c = sessionCookie(SID, false);
    expect(c).toContain(`sid=${SID}`);
    for (const part of ["HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=604800"]) expect(c).toContain(part);
    expect(c).not.toContain("Secure");
  });
  it("adds Secure on HTTPS", () => {
    expect(sessionCookie(SID, true)).toContain("; Secure");
  });
});

describe("isJsonContentType", () => {
  it("accepts application/json with optional parameters, any case", () => {
    expect(isJsonContentType("application/json")).toBe(true);
    expect(isJsonContentType("application/json; charset=utf-8")).toBe(true);
    expect(isJsonContentType("Application/JSON")).toBe(true);
  });
  it("rejects everything else, including the types a cross-site form can send", () => {
    for (const t of [null, "", "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp", "text/json"]) {
      expect(isJsonContentType(t)).toBe(false);
    }
  });
});

describe("clientIp", () => {
  it("uses cf-connecting-ip, else a fixed placeholder", () => {
    expect(clientIp(h({ "cf-connecting-ip": " 203.0.113.9 " }))).toBe("203.0.113.9");
    expect(clientIp(h({}))).toBe("unknown");
  });
});

describe("readBodyText", () => {
  const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
    new Request("https://x.test/", { method: "POST", body, headers });

  it("reads a small body", async () => {
    expect(await readBodyText(post("hello"), 100)).toEqual({ ok: true, text: "hello" });
  });
  it("reads an empty body as an empty string", async () => {
    expect(await readBodyText(post(null), 100)).toEqual({ ok: true, text: "" });
  });
  it("refuses a body over the limit, by declared length or by counting as it streams", async () => {
    expect(await readBodyText(post("x".repeat(200)), 100)).toEqual({ ok: false });
    // No Content-Length (chunked upload): counted while reading.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(60));
        c.enqueue(new Uint8Array(60));
        c.close();
      },
    });
    const chunked = new Request("https://x.test/", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(await readBodyText(chunked, 100)).toEqual({ ok: false });
  });
  it("decodes multi-byte text", async () => {
    expect(await readBodyText(post("héllo ✓"), 100)).toEqual({ ok: true, text: "héllo ✓" });
  });
  it("has a limit that fits the largest allowed message", () => {
    expect(MAX_BODY_BYTES).toBeGreaterThan(LIMITS.messageChars * 4);
  });
});

describe("parseChatBody", () => {
  const body = (o: unknown) => JSON.stringify(o);

  it("accepts both kinds and trims the message", () => {
    expect(parseChatBody(body({ kind: "evidence", message: "  ERROR x \n" }))).toEqual({ ok: true, kind: "evidence", message: "ERROR x" });
    expect(parseChatBody(body({ kind: "question", message: "why?" }))).toEqual({ ok: true, kind: "question", message: "why?" });
  });
  it("rejects bad JSON and non-objects", () => {
    for (const t of ["", "{oops", "[]", "null", '"str"', "42"]) {
      const r = parseChatBody(t);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(400);
    }
  });
  it("rejects a missing or unknown kind", () => {
    for (const kind of [undefined, "", "log", "EVIDENCE", 1, null]) {
      const r = parseChatBody(body({ kind, message: "x" }));
      expect(r.ok).toBe(false);
    }
  });
  it("rejects a missing, blank or non-string message", () => {
    for (const message of [undefined, "", "   \n", 5, null, ["a"]]) {
      expect(parseChatBody(body({ kind: "question", message })).ok).toBe(false);
    }
  });
  it("rejects an oversized message with 413, and allows exactly the limit", () => {
    const over = parseChatBody(body({ kind: "evidence", message: "x".repeat(LIMITS.messageChars + 1) }));
    expect(over).toMatchObject({ ok: false, status: 413 });
    expect(parseChatBody(body({ kind: "evidence", message: "x".repeat(LIMITS.messageChars) })).ok).toBe(true);
  });
});
