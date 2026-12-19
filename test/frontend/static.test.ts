import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (f: string) => readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");
const html = read("index.html");
const js = read("app.js") + "\n" + read("lib.js");
const headers = read("_headers");

describe("the page never builds HTML from strings", () => {
  it.each(["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "createContextualFragment", "DOMParser", "eval(", "new Function", "setTimeout(\"", "setInterval(\""])(
    "does not use %s",
    (banned) => expect(js).not.toContain(banned),
  );
});

describe("index.html has nothing a strict CSP would block", () => {
  it("has no inline script bodies", () => {
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      expect(m[1]).toMatch(/\bsrc=/);
      expect((m[2] ?? "").trim()).toBe("");
    }
  });
  it("has no inline event handlers, style attributes or javascript: URLs", () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
    expect(html).not.toMatch(/<style\b/i);
  });
  it("loads only its own script and stylesheet", () => {
    const urls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    for (const u of urls) expect(u?.startsWith("/") || u?.startsWith("data:")).toBe(true);
  });
});

describe("_headers", () => {
  const csp = /Content-Security-Policy:\s*(.+)/.exec(headers)?.[1] ?? "";
  it("has a strict CSP: nothing by default, scripts and styles only from this site, no inline", () => {
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
  });
  it("sets the other protective headers and allows the microphone only for this site", () => {
    expect(headers).toMatch(/X-Content-Type-Options:\s*nosniff/);
    expect(headers).toMatch(/Referrer-Policy:\s*no-referrer/);
    expect(headers).toMatch(/Permissions-Policy:.*microphone=\(self\)/);
  });
  it("applies to every path", () => {
    expect(headers).toMatch(/^\/\*$/m);
  });
});
