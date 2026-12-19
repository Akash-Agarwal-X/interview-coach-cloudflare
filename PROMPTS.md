# Prompt history

Built with Claude Code (Claude Sonnet 5.5) in one session, in a repo that was emptied first. Each entry below is a prompt as I sent it, word for word, followed by a one-line note of what the assistant did.

How the prompts came about: the sequence of nine prompts was drafted with Claude's help (I asked it for a step-by-step plan I could send one at a time), then I sent them in order, and Claude wrote the code in response. The design, the decisions at each step and the review of the results were part of that same conversation. An earlier, different version of this app (an interview coach) was built in this repo first. It was discarded and the repo emptied before the prompts below began, so those earlier prompts are not listed.

## Prompt 1

> I'm building an AI-powered app on Cloudflare for an SWE assignment, in an empty repo. Required parts: (1) LLM: Llama 3.3 on Workers AI; (2) workflow/coordination: Cloudflare Workflows plus a Worker and Durable Object; (3) chat user input, plus an optional voice-to-text button using the Web Speech API; (4) memory/state: a SQLite-backed Durable Object.
>
> App idea: an AI Incident & AppSec Triage Assistant. The user pastes alerts, error logs or vulnerability reports in chat over several turns, then triggers a multi-step triage Workflow that summarizes the incident, assesses severity, lists likely security/reliability root causes, and produces a prioritized remediation checklist.
>
> Before any code: check the installed Wrangler/Cloudflare types for the exact model ID, Durable Object SQLite config and Workflows API. Propose a minimal file structure, data model, HTTP routes, streaming design and security boundaries. List key tradeoffs and failure modes (mid-stream disconnect, duplicate workflow triggers, malformed model JSON, empty session). Do not write code. Wait for my approval.

Assistant: checked the Cloudflare types in a scratch folder (nothing added to the repo) and proposed a plan. No code written.

## Prompt 2

> Plan approved. Deploy as a new Worker named incident-triage. Use cookie sessions (HttpOnly, SameSite=Strict, Secure on HTTPS). Include the lightweight voice-to-text button (fills the textarea only, feature-detected, no audio sent to our server).
>
> Constraints: the model @cf/meta/llama-3.3-70b-instruct-fp8-fast has a 24,000-token context and costs about 26,668 Neurons per 1M input tokens and 204,805 per 1M output tokens, against a 10,000 Neurons/day free quota, so keep max_tokens and evidence truncation tight and document the budget maths. Don't combine JSON Mode with streaming. Keep schemas flat. Handle "JSON Mode couldn't be met" errors cleanly. Configure Durable Objects with migrations/new_sqlite_classes only (not the newer exports). Rate limiting uses the ratelimits binding with a string-integer namespace_id and period 10 or 60, as a coarse edge guard.
>
> Now create only: package.json, tsconfig, wrangler.jsonc, src/schema.ts (types, limits, flat JSON schemas, strict validators), src/prompts.ts (untrusted-evidence wrapping, tag neutralization, evidence and history budgeting) and unit tests for them. No Durable Object, Workflow or routes yet. Run typecheck and tests, then summarize.

Assistant: created the config, `src/schema.ts`, `src/prompts.ts` and their unit tests; typecheck and tests run.

## Prompt 3

> Now write src/session.ts, the SQLite-backed Durable Object (one per session). Tables for messages and triage runs. Methods: get state, chat (validate caps; one in-flight reply per session; stream with stream:true and tee() so the reply is saved even if the client disconnects, marking it partial on upstream error), reset, run completion/failure callbacks, stale-run reaping. Do the start-triage check-and-insert atomically inside the DO, with run ids <= 100 chars built from session, last user message id and an attempt number: reuse a running or done run for the same snapshot, allow a new attempt after a failed one, enforce a 60s cooldown for new runs, and treat an error whose message contains "(instance.already_exists)" as an existing run. Add unit-testable pure helpers where possible. Typecheck, test, summarize.

Assistant: wrote `src/session.ts`, `src/runs.ts` (pure helpers), `src/env.ts` and `src/runs.test.ts`; typecheck and tests run.

## Prompt 4

> Now write src/triage.ts, the Workflow: load an evidence snapshot (stop with NonRetryableError on an empty session), then four model steps (summary, severity, root-cause hypotheses split into security and reliability, prioritized P0-P3 checklist), each using JSON Mode with the flat schemas, parse with parseModelJson, validate with the strict validators, retry per step with exponential backoff, and turn "JSON Mode couldn't be met" and validation failures into a clean user-facing failure message. Save the assembled result into the DO, and on any final failure record it as a failed run. Typecheck and test, then summarize.

Assistant: wrote `src/triage.ts` (the Workflow) and `src/steps.ts` (pure helpers), tightened the prompts to treat earlier step output as untrusted too, and added tests including one that runs the whole Workflow against fakes.

## Prompt 5

> Now write src/index.ts with routes: POST/GET/DELETE /api/session, POST /api/chat (SSE), POST /api/triage, GET /api/triage/:runId. Requirements: attach nosniff, Referrer-Policy and Cache-Control: no-store to every /api/* response in code; verify Origin or Sec-Fetch-Site same-origin on every state-changing route including DELETE; require application/json on bodies; validate message kind (evidence or question) and size; apply the two ratelimits bindings per IP; never leak internal errors. Add pure helpers (origin check, cookie parsing) in a separate file with unit tests. Typecheck, test, summarize.

Assistant: wrote `src/http.ts` (pure helpers) and `src/index.ts` (the Worker) with tests for both, including the routes run against a fake environment.

## Prompt 6

> Now build the frontend in public/: index.html, app.js, style.css, plus _headers with a strict CSP (no inline scripts) for the static files. Chat log with streaming replies, an Evidence/Question toggle that auto-selects Evidence for long pastes, the voice button (feature-detected, fills the textarea only), a Run triage button that polls the run, and a report view (severity badge, summary, causes, P0-P3 checklist, any notice). Render everything with textContent, never innerHTML. Handle reload (restore the session), reset, partial replies and failed runs. Summarize when done.

Assistant: built `public/` (index.html, app.js, lib.js, style.css, _headers) and tests, including ones that run the real page code in jsdom against a fake server.

## Prompt 7

> Run typecheck, all unit tests and wrangler deploy --dry-run. Fix whatever fails. Then review your own code against our security list (injection separation, safe DOM, headers, origin checks, caps, idempotency) and tell me honestly what is not covered by tests.

Assistant: ran the three checks, reviewed the code against the security list, fixed what the review found, and reported the gaps.

## Prompt 8

> Deploy to Cloudflare (I'm logged in) and test it live with commands: a normal chat, a mid-stream cancel then reload, a triage run, a duplicate triage click, an empty-session triage, an oversized message, a cross-origin DELETE, and a retry after a failed run if you can force one. Report what worked and what didn't, fix what's broken, and redeploy.

Assistant: deployed incident-triage and ran the live tests with curl. Found and fixed three bugs (numeric tokens from Workers AI were dropped or altered; key facts came back as fragments; replies cut off at the token limit were marked complete), redeployed, and re-verified. Forced-failure test ran on a throwaway copy, since deleted.

## Prompt 9

> Write the README (what it is, how each required component maps to the code, the Neuron budget maths, security notes, honest limits, how to run and deploy). Make sure PROMPTS.md matches this session, then commit and push to the GitHub repo.

Assistant: wrote README.md, added the provenance note at the top of this file, then committed and pushed.
