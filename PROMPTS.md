# Prompt history

I built this with **Claude Code** (an AI coding assistant) in one session. This file lists my messages to it, word for word (typos left in), each followed by what the assistant did. Only the messages about this project are included.

## My messages and what happened

**1.** 
> We have one work to do, check https://job-boards.greenhouse.io/cloudflare/jobs/8495452?gh_jid=8495452, they have 1 optional assignemnt, first read it and tell me should i even apply to that job, if yes should I do that assigmwent, if yes, then do it

The assistant read the posting and the assignment text. It advised applying and doing the assignment (and flagged that the listing's title and body disagree, and that sponsorship is a risk for me). Then it chose an idea: a mock-interview coach, because it needs conversation memory and a slow multi-step review, which map well onto Durable Objects and Workflows. It wrote:
- `wrangler.jsonc`: Workers AI, a Durable Object (SQLite), a Workflow and static assets.
- `src/session.ts`: the Durable Object. It stores the chat and streams the model's reply, using `tee()` so the browser sees it live while the full reply is saved.
- `src/review.ts`: the Workflow (load transcript, summarize, score, save), with per-step retries.
- `src/index.ts`: the Worker, with input validation and routing.
- `public/index.html`: the chat page.
- Unit tests for the JSON parsing and score clamping, a README, and a first `PROMPTS.md`.

It typechecked, ran the tests and did a dry-run bundle. It could not deploy yet because I was not logged in to Cloudflare.

**2.**
> I have just created account, connnect to cloudflare and do it

The assistant ran `wrangler login` (I approved it in the browser) and deployed the Worker.

**3.**
> I just connected cloudflare

(The first live test had failed with an SSL error on the brand-new workers.dev address, and I had interrupted it.) The assistant retried: the site was reachable. It then tested the live app with commands: two chat turns, history, ending the session, and the review.

**What the live test found:** chat and memory worked, but the review Workflow failed. When asked for JSON, Workers AI sometimes returns the reply as an already-parsed object, and the code called `.trim()` on it. The assistant read the Workflow's step errors, added a `replyText()` helper plus a test, redeployed, and re-ran the test: the review now returns a summary, a score and notes.

**4.**
> Yes, create it

(In reply to "Should I create a public GitHub repo for it?") The assistant created this public repo and pushed the code.

**5.** (I asked, with a screenshot of the form field)
> Did you complted this

The assistant explained what was done and what was missing (the repo URL), which led to message 4.

**6.**
> What to do of prompt.md, will it work as per assignment

The assistant said the first version was too thin, and that one line in it was inaccurate. I asked it to rewrite it (this file).

## What I decided myself

- To do the assignment at all, and the idea of using it as a chance to show off Cloudflare's Workers AI, Workflows and Durable Objects.
- To create the Cloudflare account, log in, and approve each deploy.
- To make the repo public.
- Nothing was pushed or published without my say-so.

## What I did not do

I haven't written most of the code line by line; the assistant did, and I reviewed and tested it. The design notes in `README.md` explain the choices.
