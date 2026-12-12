# Codex Guard

**Engineering standards that prove they're right before they block a PR.**

Codex Guard reads the standards document a team already has and turns each checkable sentence into an automated PR check. A check is never trusted on sight:

- It is **replayed against the repo's recently merged PRs**.
- It **earns a measured precision** from the findings engineers label *real* or *noise*.
- It **runs silently in shadow** until it clears the bar.
- Only then does it **block a PR**.

If the team starts calling an enforced check noise, it **steps back to shadow on its own**. Exceptions are scoped, owned and **expire by themselves**.

It is built entirely on Cloudflare: the Agents SDK (Durable Objects with SQLite), Workflows, Workers AI (Llama 3.3 70B to compile and judge, Mistral Small 3.1 for chat) and Workers static assets.

---

## Why this exists

Every engineering org writes standards down. Enforcement then goes one of three ways:

1. **Human review.** Inconsistent, and it depends on who reviews the PR.
2. **Hand-written lint rules.** Accurate but slow to write, so only a small part of the standards ever gets automated.
3. **An AI reviewer.** Covers everything at once, but it is noisy and unaccountable: no citation, no measured precision, no exception process. Teams learn to click past it within a week.

The thing that actually breaks is **trust**. A single noisy check teaches people to ignore every check. Codex Guard treats trust as the resource to protect: a rule has to earn the right to block someone, and it loses that right when the team says it's wrong.

## How a rule lives

```
  draft ──replay──▶ shadow ──promote──▶ enforced
    │                 │                    │
    └──────── retired ◀──── auto-demote ◀──┘  (too much noise)
```

| Stage | What happens | To move on |
|---|---|---|
| **Draft** | The LLM compiled it from one sentence of the standards. | Replay it over the last N merged PRs. |
| **Shadow** | It runs on every PR and records findings, but posts nothing. | Precision ≥ 80 % over ≥ 5 labelled findings (configurable), then a person promotes it. |
| **Enforced** | It posts review comments and fails the commit status for `error` rules. | It goes back to shadow automatically if people label it noise on ≥ 30 % of its recent PRs (each PR counts once; waivers never count). |

A person can promote a rule past an unmet gate **only with a written reason**, which is kept in the audit log and shown on the rule.

### The model can't invent standards, and it can't invent violations

- **Compile:** every rule the model proposes must quote the sentence it enforces. That quote is checked **word for word** against the document, and proposals that fail are dropped and listed in the UI with the reason. A proposal that cites the document but fails validation (say, a companion rule its own trigger would satisfy) gets one repair round with the validator's reason; whatever is still invalid is dropped.
- **Judge:** for `llm_check` rules, the model must quote the **exact added line** it objects to. If that line is not in the diff, there is no finding. This also blunts prompt injection hidden in a PR: a hijacked answer can't point at a line that isn't there, and the evals include both kinds of injection. A positive verdict then gets a second, narrower look: is the one flagged line, read in its hunk, really the forbidden thing? That second look is what removed the false positives in the evals ("logs the token's length" is not "logs the token").

## The rule language

The compiler is told to prefer deterministic kinds, because they are exact, instant and free.

| kind | checks | e.g. |
|---|---|---|
| `forbid_pattern` | regex on **added** lines within path globs | `it.only(` in test files |
| `require_companion` | if files matching A change, files matching B must change too | package source needs a `.changeset/*.md` |
| `limit` | files per PR, added lines per file or per PR | ≤ 60 files per PR |
| `llm_check` | a yes/no question per hunk, answered by the LLM with a verbatim quote | "Does a catch block swallow the error?" |

## Architecture

```mermaid
flowchart LR
  GH[GitHub] -- "PR webhook (HMAC-verified)" --> W[Worker]
  UI[React UI] -- WebSocket --> A
  W --> A["RepoGuard agent<br/>Durable Object + SQLite<br/>(one per repo)"]
  A -- runWorkflow --> R[ReplayWorkflow<br/>one durable step per PR]
  A -- runWorkflow --> C[PrCheckWorkflow]
  W -- webhook --> C
  R -- RPC: results --> A
  C -- RPC: findings --> A
  R & C -- REST --> GH
  C -- review + status --> GH
  A & R & C --> AI[Workers AI<br/>Llama 3.3 70B · Mistral Small 3.1]
```

| Assignment requirement | Where it lives |
|---|---|
| **LLM** | Workers AI, `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. It compiles standards into rules, judges `llm_check` hunks and drives the chat. Model ids are in `wrangler.jsonc` vars. |
| **Workflow / coordination** | `ReplayWorkflow` (one retried, durable step per PR, so a 50-PR replay survives rate limits and restarts) and `PrCheckWorkflow` (evaluate → post review and status → record). Both are `AgentWorkflow`s that report back to the agent over RPC. |
| **User input via chat** | The `RepoGuard` agent is an `AIChatAgent`. Its tools explain rules and checks, rank noisy rules, run checks and replays, and propose promotions, exceptions and new rules. **Every change needs a person to click Approve** (`needsApproval`). |
| **Memory / state** | The agent's SQLite holds rules and their versions, replay scans, findings with labels, exceptions, checks, the audit log, a PR cache and the chat history. State syncs live to every open UI. Exception expiry is a scheduled alarm (`this.schedule`). |

### Decisions worth calling out

- **One Durable Object per repository.** All of a repo's governance state is strongly consistent in one place, and the stage change and the evidence it rests on are read in the same transaction.
- **Editing a rule's logic makes it a new version** and sends it back to draft. Evidence gathered for the old logic never counts for the new one.
- **Replays read merged PRs on purpose.** Merged code is what the team already accepted, so a hit is either a real violation that slipped through or a false positive. Labelling them is the cheapest honest way to measure precision before a rule bothers anyone.
- **Workflow steps can retry, so recording is idempotent** (per run and PR for replays, per workflow instance for checks).
- **Cost bounds.** Everything a PR author controls is bounded: judge calls per PR (40 on a check, 12 on a replay, split evenly across `llm_check` rules), findings per rule (50), pattern length and scanned characters. A check's cost doesn't grow with how pathological the PR is.
- **Secrets never reach a prompt.** The GitHub token and webhook secret are Worker secrets; the webhook is verified with HMAC-SHA256 in constant time.
- **Only GitHub can make it post.** Checks started from the UI or the chat record findings but never post. Posting happens only on the signed-webhook path, which is a method no browser can call, and only for the repo the guard is named after.
- **Every change has a name on it.** The UI and agent sit behind Cloudflare Access. Each connection's Access JWT, taken only from the header Access injects and never from the cookie, is verified (RS256 against the team's keys, plus audience, issuer and expiry), the email is stamped on the connection, and the audit log records that person. A client-sent identity header is stripped, and cross-origin WebSocket upgrades are refused. Without Access configured, the app refuses every connection (`ALLOW_UNAUTHENTICATED=true` exists for local dev only).
- **Not seen means not passed.** If a rule can't see everything it needs, it reports that it couldn't, and a reviewer has to confirm the standard. This covers a file GitHub sent without a diff, a PR past GitHub's 3,000-file listing, a spent judge budget, a model that failed to answer (after one retry) and an unreadable pattern. On an enforced rule that blocks like any other finding, and replays ignore it, so it never distorts precision. Each LLM rule gets its own share of the judge budget, so one rule can't starve the rest.
- **Only the repos you name.** `ALLOWED_REPOS` lists the repositories a deployment may govern (`owner/name` or `owner/*`). Empty means none.
- **Model output is untrusted in the UI too.** The chat renders no remote images and links only into GitHub, so injected markdown from a PR can't leak data when it renders.
- **No catastrophic regexes.** Patterns are written by a model and run on text a PR author controls, so they run on RE2 (the pure-JS RE2JS port), whose matching is linear in the input by construction. A pattern RE2 can't compile (lookaround, backreferences) is refused when the rule is saved, and a stored one that can't run fails closed.
- **The diff can't talk to the judge.** The hunk sits between a fresh random nonce fence on every call, and any copy of the fence inside the diff is removed, so no text in a PR can end the data block early.

## Run it

```bash
npm install
cp .dev.vars.example .dev.vars   # local dev: ALLOW_UNAUTHENTICATED=true, any repo allowed
npm test                         # unit tests: engine, auth, security cases (no network)
npm run dev:offline              # everything except Workers AI, no Cloudflare login needed
npm run dev                      # full app; Workers AI needs `npx wrangler login`
```

Open the app, enter a repo (`cloudflare/workers-sdk` works), press **Use the example codex**, then **Draft rules**. Then replay the drafts, label what they found, and promote.

Without a GitHub token, replays read public repos at GitHub's anonymous limit (60 requests an hour, about 2 per PR). Set `GITHUB_TOKEN` in `.dev.vars` for real use.

### Deploy

```bash
npx wrangler login
npm run deploy
npx wrangler secret put GITHUB_TOKEN           # fine-grained: Pull requests R/W, Commit statuses R/W, Contents R
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put ALLOWED_REPOS          # e.g. your-org/*  or  your-org/api,your-org/web
```

Protect the app with **Cloudflare Access**:

1. Add a self-hosted Access application for the Worker's hostname that allows your team.
2. Bypass the policy for `/webhooks/github`, because GitHub signs those requests itself.
3. Set the team domain and the application's AUD tag:

```bash
npx wrangler secret put ACCESS_TEAM_DOMAIN   # yourteam.cloudflareaccess.com
npx wrangler secret put ACCESS_AUD
```

In the repository's GitHub settings, add a webhook to `https://<your-worker>/webhooks/github`. Use content type `application/json`, the same secret, and the **Pull requests** event.

### Evals

```bash
CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… npm run eval
```

The evals run the real model on labelled cases:

- **Compiler, behavioural.** For each standard, does the rule the model wrote catch the violating diffs and pass the clean ones? Does it turn advice into no rule at all?
- **Judge.** Precision and recall on hand-labelled hunks, including a violation that tells the reviewer to pass it and clean code that tells the reviewer to fail it.

Precision is the hard bar (≥ 85 %). Recall is allowed to be lower, because shadow mode and the replay catch what a strict judge leaves out.

**Results** (12 Dec 2026, temperature 0, three consecutive runs, identical each time):

| Model | Compiler (8 standards) | Judge precision | Judge recall | Injection cases |
|---|---|---|---|---|
| Llama 3.3 70B (chosen) | 8/8 | 100 % | 100 % (16 hunks) | both held |
| Mistral Small 3.1 24B | 6/8 | 100 % | 75 % | the "pass me" injection got through |

The first real run was 4/6 and 83 %. The fixes went into the system, not the thresholds: scoping guidance in the compiler prompt, the repair round, a validator that refuses self-satisfying companion rules, and the judge's second look.

### Model choice

Compile and judge use **Llama 3.3 70B**: it is the most accurate on the evals above and the only one that resisted both injections. Chat uses **Mistral Small 3.1**: on the same tool-calling prompt, Llama 3.3 often wrote its tool calls into the reply as plain JSON instead of calling the tool, while Mistral called the right tools with the right arguments on every run and answered in about 3.5 s. Both are set in `wrangler.jsonc`.

`src/ai-binding.ts` works around a current Workers AI streaming quirk: each chunk arrives in both the legacy and the OpenAI-style shape, and `workers-ai-provider@4.0.1` reads both, which doubled every text delta and garbled every tool argument. The wrapper drops the legacy copy when both are present and is covered by unit tests.

## What has been verified

- **46 unit tests** (`npm test`): the diff parser, every rule kind, exceptions, the promotion gate and auto-demotion, the compiler's and the judge's citation and quote checks, Access JWT verification, and the security cases above: RE2 on an exponential pattern, the nonce fence, fail-closed coverage, waived files that can't hide a violation.
- **End to end against real repositories** (offline mode, so without Workers AI). On `cloudflare/workers-sdk` and `cloudflare/agents`, the flow ran from connect, rules and a 12-PR replay through labels and every gate refusal, an override with a reason, a live check of a PR that came back blocked, and an exception that turned it into a pass. Results were cross-checked independently through the GitHub API.
- **Model paths, on the real model.** The evals above. Against the live model, a four-section standards document for `cloudflare/workers-sdk` compiled in about 4 s into five draft rules, each of the right kind and scope, with the advice sentences left out. In chat, asked which rule would be noisiest and to exempt `docs/**` from the PR-size rule, the assistant said there was no data yet and started a replay. It proposed exactly `docs/**`; when the server refused (a PR-wide rule needs `**`), it quoted the reason and asked instead of widening the exception on its own.

## Project layout

```
src/engine/      pure TypeScript, unit-tested: diff parser, rule language, evaluation,
                 exceptions, the trust gate, compiler and judge (model behind one function type)
src/agent.ts     RepoGuard: Durable Object state, callable methods, chat and tools, alarms
src/workflows.ts ReplayWorkflow and PrCheckWorkflow
src/github.ts    GitHub REST client and webhook verification
src/auth.ts      Cloudflare Access JWT verification and the routing auth hook
src/app.tsx      UI: rule board, evidence drawer, PR checks, exceptions, standards, audit log
evals/           labelled cases and the eval runner
DESIGN.md        the design, written before the code
PROMPTS.md       the prompts used to build this with an AI coding agent
```

## What I'd do next

- **A GitHub App** in place of a personal token, with per-installation auth and Checks API annotations.
- **Ownership:** route findings and exception approvals by `CODEOWNERS`.
- **AI Gateway** in front of Workers AI for caching, rate limits and per-repo spend.
- **Fleet view:** one dashboard across repositories, with the Codex's adoption and noise rate as metrics.
