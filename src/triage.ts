import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Env } from "./env";
import {
  ASSESSMENT_SYSTEM,
  CAUSES_SYSTEM,
  CHECKLIST_SYSTEM,
  SUMMARY_SYSTEM,
  buildEvidenceBlock,
} from "./prompts";
import {
  ASSESSMENT_SCHEMA,
  CAUSES_SCHEMA,
  CHECKLIST_SCHEMA,
  LIMITS,
  MODEL,
  SUMMARY_SCHEMA,
  assemble,
  validateAssessment,
  validateCauses,
  validateChecklist,
  validateSummary,
  type TriageParams,
  type TriageResult,
} from "./schema";
import { MARK, buildStepInput, failureMessage, isQuotaError, noticeFor, structured } from "./steps";

/**
 * Each model step retries on its own: a flaky call in step 3 never repeats
 * steps 1 and 2, whose results the Workflow already saved. Two retries means
 * three tries, spaced 3s then 6s. Retries only happen after a failure.
 */
const MODEL_STEP = {
  retries: { limit: 2, delay: "3 seconds", backoff: "exponential" },
  timeout: "90 seconds",
} as const;

type Ask = (system: string, user: string, schema: object, maxTokens: number) => () => Promise<unknown>;

/**
 * Runs the triage in durable steps: load the evidence, summarise, assess
 * severity, list root-cause hypotheses, write the checklist, then save the
 * report into the session's Durable Object. If anything gives up for good the
 * run is recorded as failed with a plain message, so the page never waits
 * on a run that is already dead.
 */
export class TriageRun extends WorkflowEntrypoint<Env, TriageParams> {
  async run(event: WorkflowEvent<TriageParams>, step: WorkflowStep): Promise<TriageResult> {
    const { sessionId, runId } = event.payload;
    const session = this.env.SESSION.get(this.env.SESSION.idFromName(sessionId));

    // JSON Mode and streaming cannot be combined, so these calls never stream.
    const ask: Ask = (system, user, schema, maxTokens) => async () => {
      try {
        const out = (await this.env.AI.run(MODEL, {
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          max_tokens: maxTokens,
          temperature: 0.2,
          response_format: { type: "json_schema", json_schema: schema },
        })) as unknown as { response?: unknown };
        return out.response;
      } catch (e) {
        // Out of free quota: retrying cannot help, so stop retrying this step.
        if (isQuotaError(e)) throw new NonRetryableError(`${MARK.quota} daily limit reached`);
        throw e;
      }
    };

    try {
      const evidence = await step.do("load evidence", async () => {
        const rows = await session.getEvidence(runId);
        if (!rows.some((r) => r.kind === "evidence")) {
          throw new NonRetryableError(`${MARK.noEvidence} nothing to analyse`);
        }
        const block = buildEvidenceBlock(rows, LIMITS.evidenceBudgetChars);
        return { text: block.text, notice: noticeFor(block) ?? null };
      });

      const summary = await step.do("summarize", MODEL_STEP, () =>
        structured(
          ask(SUMMARY_SYSTEM, buildStepInput(evidence.text, null, "Summarise the incident."), SUMMARY_SCHEMA, LIMITS.stepMaxTokens.summary),
          validateSummary,
        ),
      );

      const assessment = await step.do("assess severity", MODEL_STEP, () =>
        structured(
          ask(ASSESSMENT_SYSTEM, buildStepInput(evidence.text, summary, "Assess the severity."), ASSESSMENT_SCHEMA, LIMITS.stepMaxTokens.severity),
          validateAssessment,
        ),
      );

      const causes = await step.do("find root causes", MODEL_STEP, () =>
        structured(
          ask(
            CAUSES_SYSTEM,
            buildStepInput(evidence.text, { ...summary, ...assessment }, "List likely root-cause hypotheses."),
            CAUSES_SCHEMA,
            LIMITS.stepMaxTokens.causes,
          ),
          validateCauses,
        ),
      );

      const checklist = await step.do("write checklist", MODEL_STEP, () =>
        structured(
          ask(
            CHECKLIST_SYSTEM,
            buildStepInput(evidence.text, { ...summary, ...assessment, ...causes }, "Write the prioritised remediation checklist."),
            CHECKLIST_SCHEMA,
            LIMITS.stepMaxTokens.checklist,
          ),
          validateChecklist,
        ),
      );

      // The timestamp is made inside a step so a replay of the Workflow reuses it.
      const report = await step.do("assemble report", async () =>
        assemble(summary, assessment, causes, checklist, evidence.notice ?? undefined, new Date().toISOString()),
      );

      await step.do("save report", async () => {
        await session.completeRun(runId, report);
      });
      return report;
    } catch (e) {
      await step.do("record failure", async () => {
        await session.failRun(runId, failureMessage(e));
      });
      throw e; // keep the instance in the errored state so it shows up in the dashboard
    }
  }
}
