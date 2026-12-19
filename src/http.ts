import { SESSION_ID } from "./runs";
import { KINDS, LIMITS, type Kind } from "./schema";

/**
 * Pure HTTP helpers for the Worker, free of the Workers runtime so they can
 * be unit-tested directly.
 */

/** Added to every /api/* response in code (the static-assets `_headers` file does not cover Worker responses). */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/** A request body is at most this many bytes: 8,000 characters of 4-byte text plus JSON framing. */
export const MAX_BODY_BYTES = 48 * 1024;

export const SESSION_COOKIE = "sid";
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export function isStateChanging(method: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}

/**
 * CSRF guard for routes that change something. A browser always sends Origin
 * (on POST/DELETE) or Sec-Fetch-Site, and a page on another site cannot forge
 * either. A client that sends neither (curl, tests) is not a browser, so there
 * is no ambient cookie for an attacker to ride on, and it is allowed.
 */
export function isSameOrigin(headers: Headers, url: URL): boolean {
  const origin = headers.get("origin");
  if (origin !== null) return origin === url.origin;
  const site = headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  return true;
}

/**
 * The session id from the Cookie header, or null. Strict on purpose: if the
 * header carries several `sid` cookies that disagree, or any is malformed, it
 * counts as no session rather than guessing which one to trust.
 */
export function getSessionId(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const values: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) values.push(part.slice(eq + 1).trim());
  }
  const first = values[0];
  if (first === undefined || values.some((v) => v !== first) || !SESSION_ID.test(first)) return null;
  return first;
}

/** 128 random bits as 32 lowercase hex characters. */
export function newSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function sessionCookie(id: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure ? "; Secure" : ""}`;
}

export function isJsonContentType(header: string | null): boolean {
  return (header ?? "").split(";")[0]?.trim().toLowerCase() === "application/json";
}

export function clientIp(headers: Headers): string {
  return headers.get("cf-connecting-ip")?.trim() || "unknown";
}

/** Reads a request body without ever holding more than `maxBytes` in memory. */
export async function readBodyText(request: Request, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) return { ok: false };
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false };
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(all) };
}

export type ChatInput = { ok: true; kind: Kind; message: string } | { ok: false; status: number; error: string };

/** Validates the body of POST /api/chat: `{ "kind": "evidence" | "question", "message": string }`. */
export function parseChatBody(text: string): ChatInput {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: "The request body must be valid JSON." };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, status: 400, error: "The request body must be a JSON object." };
  }
  const { kind, message } = body as Record<string, unknown>;
  if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) {
    return { ok: false, status: 400, error: "kind must be 'evidence' or 'question'." };
  }
  if (typeof message !== "string" || !message.trim()) {
    return { ok: false, status: 400, error: "message must be a non-empty string." };
  }
  if (message.length > LIMITS.messageChars) {
    return { ok: false, status: 413, error: `That message is too long (max ${LIMITS.messageChars} characters). Split it or paste the relevant part.` };
  }
  return { ok: true, kind: kind as Kind, message: message.trim() };
}
