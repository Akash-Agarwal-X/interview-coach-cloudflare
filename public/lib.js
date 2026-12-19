// @ts-check
// Small pure helpers for the page, kept apart from app.js so they can be unit-tested.

/**
 * Which kind a freshly pasted block of text probably is. Long or multi-line
 * pastes are almost always logs, alerts or reports.
 * @param {string} text
 * @returns {"evidence" | "question"}
 */
export function suggestKind(text) {
  const t = String(text ?? "");
  const lines = t.split(/\r\n|\r|\n/).length;
  return t.length > 200 || lines >= 4 ? "evidence" : "question";
}

/**
 * Reads the server-sent-event stream from /api/chat ("data: {"response":"..."}"
 * lines, then "data: [DONE]"). Chunks can split a line anywhere.
 */
/**
 * The text in one streamed chunk. Workers AI sends it twice: in
 * choices[0].delta.content (always the exact string) and in "response", where a
 * token that looks like a number is turned into a JSON number (".113" arrives as
 * 0.113, losing the original text). Prefer the delta, then a string "response",
 * and use a number only as a last resort.
 * @param {any} chunk
 * @returns {string}
 */
export function pieceOf(chunk) {
  if (typeof chunk !== "object" || chunk === null) return "";
  const delta = chunk.choices?.[0]?.delta?.content;
  if (typeof delta === "string") return delta;
  if (typeof chunk.response === "string") return chunk.response;
  return typeof chunk.response === "number" && Number.isFinite(chunk.response) ? String(chunk.response) : "";
}

export class SseParser {
  constructor() {
    /** True once "[DONE]" has been seen: the reply is complete. */
    this.done = false;
    /** True if the model stopped at its token limit, so the reply ends mid-thought. */
    this.truncated = false;
    this.buffer = "";
  }

  /**
   * @param {string} chunk
   * @returns {string[]} the new pieces of reply text in this chunk
   */
  push(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    /** @type {string[]} */
    const pieces = [];
    for (const line of lines) {
      const piece = this.line(line);
      if (piece) pieces.push(piece);
    }
    return pieces;
  }

  /** Handles a last line that had no trailing newline. @returns {string[]} */
  flush() {
    const rest = this.buffer;
    this.buffer = "";
    const piece = rest ? this.line(rest) : "";
    return piece ? [piece] : [];
  }

  /** @param {string} raw @returns {string} */
  line(raw) {
    const line = raw.trim();
    if (!line.startsWith("data:")) return "";
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      this.done = true;
      return "";
    }
    try {
      const chunk = JSON.parse(payload);
      if (chunk?.choices?.[0]?.finish_reason === "length") this.truncated = true;
      return pieceOf(chunk);
    } catch {
      return "";
    }
  }
}

const SEVERITIES = ["critical", "high", "medium", "low", "info"];

/** A CSS class for a severity, never anything the server could make up. @param {unknown} severity */
export function severityClass(severity) {
  return SEVERITIES.includes(/** @type {string} */ (severity)) ? /** @type {string} */ (severity) : "info";
}

/**
 * Text to show when a request fails: the server's own message when it sent one.
 * @param {number} status 0 for "could not reach the server"
 * @param {unknown} serverMessage
 */
export function errorText(status, serverMessage) {
  if (typeof serverMessage === "string" && serverMessage.trim()) return serverMessage.trim();
  if (status === 0) return "Can't reach the server. Check your connection and try again.";
  if (status === 401) return "Your session expired. Reload the page.";
  if (status === 403) return "That request was blocked. Reload the page and try again.";
  if (status === 413) return "That is too large to send.";
  if (status === 429) return "Too many requests. Wait a minute and try again.";
  if (status >= 500) return "Something went wrong on the server. Try again in a moment.";
  return "That didn't work. Try again.";
}

/** @param {number} length @param {number} max */
export function countLabel(length, max) {
  return `${length.toLocaleString("en-US")} / ${max.toLocaleString("en-US")}`;
}
