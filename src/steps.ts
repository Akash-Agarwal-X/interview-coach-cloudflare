import { neutralize } from "./prompts";
import { SchemaError, isJsonModeError, parseModelJson } from "./schema";

/**
 * Pure pieces of the triage Workflow, free of the Workers runtime so they can
 * be unit-tested. The Workflow engine may re-wrap errors that cross a step
 * boundary, so failures are recognised by a marker in the message, never by
 * their class.
 */
export const MARK = {
  jsonMode: "[json_mode]",
  invalid: "[invalid_output]",
  noEvidence: "[no_evidence]",
  quota: "[quota]",
} as const;

export class StepError extends Error {
  constructor(marker: string, detail: string) {
    super(`${marker} ${detail}`);
    this.name = "StepError";
  }
}

/**
 * Runs one model call and turns the reply into a validated value. `call`
 * returns the model's raw `response` field. Anything the model got wrong
 * becomes a StepError (which the step's retry policy will retry); anything
 * else (network, platform) is passed through untouched.
 */
export async function structured<T>(call: () => Promise<unknown>, validate: (x: unknown) => T): Promise<T> {
  let raw: unknown;
  try {
    raw = await call();
  } catch (e) {
    if (isJsonModeError(e)) throw new StepError(MARK.jsonMode, "the model could not satisfy the JSON schema");
    throw e;
  }
  try {
    return validate(parseModelJson(raw));
  } catch (e) {
    if (e instanceof SchemaError) throw new StepError(MARK.invalid, e.message);
    throw e;
  }
}

/** Workers AI refuses further calls once the daily free quota is spent. Best-effort match on its wording. */
export function isQuotaError(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return /daily free allocation|used up your daily|\b4006\b|neurons/i.test(message);
}

/** The text shown to the user when a run fails. Never includes raw model output or internal detail. */
export function failureMessage(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (message.includes(MARK.noEvidence)) return "There is no evidence to analyse. Paste some logs, alerts or a report first.";
  if (message.includes(MARK.quota) || isQuotaError(e)) {
    return "The AI service's daily free limit has been reached. Try again tomorrow.";
  }
  if (message.includes(MARK.jsonMode)) {
    return "The model could not produce a valid report for this input. Try again, or trim the evidence to the key lines.";
  }
  if (message.includes(MARK.invalid)) return "The model returned an incomplete report. Try again.";
  return "The analysis failed. Try again in a minute.";
}

/**
 * The user message for one step: the evidence, then (for later steps) what
 * earlier steps concluded, then a one-line task. Earlier conclusions are
 * model output derived from untrusted text, so they are fenced and
 * neutralised exactly like the evidence is.
 */
export function buildStepInput(evidence: string, findings: object | null, task: string): string {
  const parts = [evidence];
  if (findings) parts.push(`<findings>\n${neutralize(JSON.stringify(findings))}\n</findings>`);
  parts.push(`Task: ${task}`);
  return parts.join("\n\n");
}

/** A short note for the report when the evidence did not all fit. */
export function noticeFor(block: { omitted: number; truncated: boolean }): string | undefined {
  const notes: string[] = [];
  if (block.omitted > 0) {
    notes.push(`${block.omitted} older message${block.omitted === 1 ? " was" : "s were"} left out to fit the model's input limit.`);
  }
  if (block.truncated) notes.push("The latest message was too long, so only its end was analysed.");
  return notes.length ? notes.join(" ") : undefined;
}
