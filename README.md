# Interview Coach on Cloudflare

An AI-powered mock-interview coach built only on Cloudflare's platform, for the optional assignment on the Software Engineer role.

You tell it a role and what to practise (behavioural, coding, system design). It asks one question at a time, gives short feedback on each answer, and remembers the whole session. When you finish, it reviews the session and gives a score, strengths and things to work on.

**Live demo:** https://interview-coach.akashagarwal2908.workers.dev

## How it maps to the brief

| Requirement | What I used |
|---|---|
| LLM | Llama 3.3 70B (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on **Workers AI**, streamed to the browser |
| Workflow / coordination | A **Workflow** (`SessionReview`) reviews the session in retried steps: load transcript, summarize, score, save. A **Worker** routes requests. |
| User input | A chat page served with **Workers Static Assets** (`public/`) |
| Memory / state | One **Durable Object** per session (`CoachSession`, SQLite storage) keeps the conversation and the review. Refreshing the page resumes the session. |

## Layout

- `src/index.ts`: the Worker. Validates input, routes `/api/*` to the session's Durable Object, starts the Workflow.
- `src/session.ts`: the Durable Object. Stores messages, streams the model's reply (`stream.tee()` so the client gets it live while the full reply is saved), exposes `getTranscript`/`getReview`/`saveReview` over RPC.
- `src/review.ts`: the Workflow. Each step retries on its own with exponential backoff, so a flaky model call never redoes earlier steps. The scoring step asks for JSON and throws if it doesn't get it, so the step retries.
- `public/index.html`: the chat UI (no framework, no build step).

## Run it

```bash
npm install
npx wrangler login          # once
npx wrangler dev            # Workers AI runs remotely, so this needs the login
npx wrangler deploy         # publishes to your workers.dev subdomain
```

```bash
npm test                    # unit tests for the JSON parsing and score clamping
npx tsc                     # typecheck
```

## Design notes

- **Why a Durable Object for memory:** a session is one small, strongly consistent unit of state, and the object is also the single writer, so two quick messages can't interleave badly.
- **Why a Workflow for the review:** it is slow, makes two model calls, and can fail halfway. Durable steps with per-step retries fit that better than one long request.
- **Safety:** session ids are validated, messages are capped at 4000 characters, history sent to the model is capped at the last 30 turns, and the UI renders everything with `textContent` (never as HTML).
- **Honest limits:** sessions are identified by an unguessable id in the browser's local storage, with no accounts. There is no rate limiting; for a real launch I'd add Turnstile or a rate-limit binding and a TTL that deletes idle sessions with a Durable Object alarm.

## Prompt history

AI-assisted coding was used (Claude Code). See [PROMPTS.md](PROMPTS.md).
