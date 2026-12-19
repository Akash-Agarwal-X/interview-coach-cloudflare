# Incident & AppSec Triage Assistant

A small AI app on Cloudflare. You paste alerts, logs or a vulnerability report, chat about them, then press **Run triage** to get a structured report: a severity badge, summary, impact, likely security and reliability causes, and a P0–P3 remediation checklist.

Live: https://incident-triage.akashagarwal2908.workers.dev

It is a triage *aid*. The report lists hypotheses drawn only from what you pasted; it cannot see your systems, and its output should be verified before anyone acts on it.

## How the required components map to the code

| Requirement | What I used | Where |
|---|---|---|
| **LLM** | Llama 3.3 70B (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on Workers AI. Chat streams; triage uses JSON Mode with a schema per step. | model id and limits: [`src/schema.ts`](src/schema.ts); prompts: [`src/prompts.ts`](src/prompts.ts); chat call: [`src/session.ts`](src/session.ts); triage calls: [`src/triage.ts`](src/triage.ts) |
| **Workflow / coordination** | A **Cloudflare Workflow** runs the triage as durable steps with retries (load evidence → summarise → assess severity → find causes → write checklist → assemble → save). A **Worker** routes requests; a **Durable Object** coordinates one session. | Workflow: [`src/triage.ts`](src/triage.ts) (`TriageRun`); Worker: [`src/index.ts`](src/index.ts); DO: [`src/session.ts`](src/session.ts) (`TriageSession`) |
| **User input via chat (+ voice)** | A chat page with an Evidence / Question toggle. An optional Dictate button uses the browser's Web Speech API, is hidden if unsupported, and only fills the textbox. | [`public/index.html`](public/index.html), [`public/app.js`](public/app.js), [`public/lib.js`](public/lib.js) |
| **Memory / state** | A **SQLite-backed Durable Object**, one per session, holds the messages and triage runs. A cookie holds only a random session id. Reload restores everything. | [`src/session.ts`](src/session.ts) (tables `messages`, `runs`) |

Bindings are in [`wrangler.jsonc`](wrangler.jsonc): `AI`, `SESSION` (Durable Object), `TRIAGE` (Workflow), and two rate limiters.

### How a request flows

```
browser ──► Worker (src/index.ts)
              │  origin check, size/type checks, per-IP rate limit, security headers
              ├─ POST /api/chat ───► TriageSession DO ──► Workers AI (streamed)
              │                        saves the user message first, tees the stream,
              │                        saves the reply even if the browser disconnects
              ├─ POST /api/triage ─► TriageSession DO: atomically "start run" ─► Workflow TriageRun
              │                        Workflow steps ──► Workers AI (JSON Mode) ──► DO.completeRun()
              └─ GET  /api/triage/:id ► DO returns running | done | failed
```

API: `POST|GET|DELETE /api/session`, `POST /api/chat` (SSE stream), `POST /api/triage`, `GET /api/triage/:runId`.

## Neuron budget maths

Workers AI's free quota is **10,000 Neurons a day**. This model costs about 26,668 Neurons per 1M input tokens and 204,805 per 1M output tokens, with a 24,000-token context window. The code budgets with a pessimistic 2 characters per token (real logs are nearer 3–4), and a test in `schema.test.ts` fails if a limit is changed to break the budget.

| Action | Worst case (as budgeted) | Why |
|---|---|---|
| One chat turn | ≈ 190 Neurons | ≤ 8,000 chars of history in, ≤ 350 tokens out |
| One triage run | ≈ 1,020 Neurons | 4 model calls, each with ≤ 10,000 chars of evidence in; ≤ 1,700 output tokens in total |
| Largest single call | ≈ 7,800 tokens | far under the 24,000-token window |

So the worst case is about **9 triage runs or 50 chats a day** on the free tier.

What I actually measured: Workers AI reports usage on each chat stream. Three live chat turns cost 36, 52 and 128 Neurons (1,230–2,117 tokens in, 94–350 out), well under the 190 estimate. I did **not** measure a full triage run's cost, so the ~1,020 figure is an estimate, not an observation.

Retries cost extra: a step can run up to 3 times. I did not verify whether a failed JSON-Mode call is billed.

## Security notes

- **Prompt-injection separation.** Pasted logs are untrusted. Evidence, analyst notes, earlier findings and earlier model replies are each wrapped in delimiter tags, look-alike tags inside them are stripped, and the system prompts say the tagged text is data, never instructions. The model has no tools and no network access, so the worst a successful injection can do is distort the text of a report. Delimiters are advice to the model, not a hard barrier.
- **Safe DOM.** Everything from the server or the model is put on the page with `textContent`/`createElement`; there is no `innerHTML` in the app, and a test greps for it. Severity classes come from a fixed list.
- **Headers.** The static files get a strict CSP from [`public/_headers`](public/_headers): `default-src 'none'`, scripts and styles from the same origin only, no inline script or style, `frame-ancestors 'none'`. API responses get their own security headers from code, because `_headers` only applies to static assets.
- **Origin checks.** Every state-changing route (POST, DELETE) rejects requests whose `Origin` or `Sec-Fetch-Site` shows another site, including `Origin: null`. Cookie: `HttpOnly`, `SameSite=Strict`, `Secure` on HTTPS.
- **Caps.** 8,000 characters per message, 48 KB request bodies (also when sent chunked), 40 messages per session, one reply at a time per session, a 60-second gap between analyses, and per-IP rate limits (10 chats/min, 3 triage starts/min).
- **Idempotency.** Starting a triage is one atomic check-and-insert in the Durable Object, and the run id is derived from the session, the latest message and the attempt number. Two simultaneous clicks, or a third click mid-run, return the same run. Finishing a run only works from `running` (a late valid report may still replace a timeout failure).
- **Privacy.** The app stores what you paste until you press Reset. Pasted text is sent to Workers AI. Dictation in Chrome/Safari goes through the browser vendor's speech service, not this app. The page tells users not to paste secrets.

## Tests, and what they do and do not cover

`npm test` runs 206 tests; `npm run typecheck` checks the Worker, the page script and the tests.

Covered by unit tests: schemas and validators, prompt building and tag stripping, the stream parser (server and page), the HTTP helpers, every Worker route against a fake environment, the whole Workflow against fakes (success, retries, failure paths), and the page itself in jsdom against a fake server (restore on reload, streaming, partial replies, failed runs, reset, voice).

Checked live with `curl` after deploying: normal chat; a client cancelling mid-stream and then reloading; a full triage run; two simultaneous triage clicks; triage with no evidence and with no session; oversized messages and bodies; cross-origin POST/DELETE; and a forced failure followed by a retry (done on a throwaway copy of the Worker that was deleted afterwards).

**Not covered:**
- The Durable Object class has no unit tests (it needs the Workers runtime). It is exercised only by the live checks above.
- Real Workflow retry timing, and whether failed model calls are billed, were not tested.
- The page has not been tested in a real browser: layout, whether the CSP blocks anything unexpected, and the real speech recognition (the voice test uses a fake recogniser).
- No load testing, and the per-IP rate limiter was not stress-tested.

## Honest limits

- **No global daily budget.** The per-IP limits do not protect the shared free quota. One heavy user or a script can use up the day's Neurons, after which the app shows a "daily free limit reached" message until the next day.
- **Stored sessions never expire** until the user presses Reset, even though the cookie lasts 7 days. A real product would add a cleanup timer.
- **Session ids are random but unsigned.** A made-up well-formed id just gets an empty session; it cannot read anyone else's.
- **Retrying after a fast failure waits out the rest of the 60-second cooldown.**
- **A reply is saved when it finishes.** Reloading while a reply is still generating shows your question with no answer until it completes. Replies that hit the 350-token cap are saved as partial and labelled "cut off".
- **Report quality is the model's.** Titles can be vague and causes are hypotheses; sometimes a cause is only loosely supported by the quoted line.
- **Only the last ~10,000 characters of evidence** reach the model for a triage (newest first); the report says when older material was left out.
- Single language (English), one free-tier model, no accounts.

## Run and deploy

Requires Node 20+ and a Cloudflare account (the free plan is enough).

```bash
npm install
npm test            # unit tests
npm run typecheck
npm run dev         # local dev server (Workers AI calls go to Cloudflare)
npx wrangler login  # once
npm run deploy      # deploys the Worker, Durable Object, Workflow and static files
```

No secrets or API keys are used: Workers AI, the Durable Object and the Workflow are bindings declared in `wrangler.jsonc`. To deploy under another name, change `name` there and the Workflow `name`.

## Layout

```
src/index.ts      Worker: routes, origin/size checks, rate limits
src/session.ts    Durable Object: SQLite state, chat streaming, atomic run start
src/triage.ts     Workflow: the durable multi-step analysis
src/schema.ts     limits, budget maths, JSON schemas, validators
src/prompts.ts    system prompts, injection-safe wrapping, history building
src/http.ts       headers, cookie, body reading
src/runs.ts       run ids, stream collector
src/steps.ts      model-step helpers and error messages
public/           the page (index.html, app.js, lib.js, style.css, _headers)
test/frontend/    page tests (jsdom) and static guards
PROMPTS.md        the prompts used to build this, in order
```
