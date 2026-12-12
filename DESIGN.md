# Codex Guard: design

## The problem

Every engineering org writes its standards down: "every migration ships with a test", "no secrets in code", "API changes update the docs". Enforcing them goes one of three ways, and all three break down.

1. **Human review.** Inconsistent and slow, and it depends on who reviews the PR.
2. **Hand-written lint rules.** Accurate, but each one takes an engineer days, so only a small part of the standards ever gets automated.
3. **An AI reviewer.** Covers everything right away, but it is noisy and nobody can account for it: it cites no source, nobody has measured its precision, and it has no exception process. Engineers learn to ignore it within a week.

The real failure mode is **trust**. One noisy check teaches a whole team to click past every check. A guardrail is only worth having while people believe it.

## The idea

**A standard has to prove it is accurate before it may block anyone.**

Codex Guard reads the written standards and turns each one into a checkable rule. Every rule then goes through the lifecycle below, and a person decides each promotion:

```
  draft ──replay──▶ shadow ──promote──▶ enforced
    │                 │                    │
    └──────── retired ◀──── auto-demote ◀──┘ (noise too high)
```

1. **Compile.** The LLM reads the standards (markdown) and proposes rules in a small typed language. Every rule must quote the sentence it comes from. That quote is checked word for word against the document, and a rule whose quote is not in the document is dropped. The model cannot invent standards.
2. **Replay.** A Workflow runs the draft rule over the repo's last N merged PRs. Merged PRs are code the team already accepted, so every hit is either a real violation that slipped through or a false positive. A reviewer labels hits *real* or *noise*, and Codex Guard reports the rule's measured precision and how often it would have fired.
3. **Shadow.** The rule runs on live PRs and records findings, but stays silent. This is where it builds a track record.
4. **Enforced.** The rule posts review comments and a failing commit status. Promotion requires a finished replay, a precision at or above the bar (default 80 % over at least 5 labels), and a person's approval.
5. **Auto-demote.** If people label an enforced rule's findings *noise* on too many of its recent PRs, Codex Guard moves it back to shadow and says why. It counts PRs, not findings, and only human labels: a PR author controls how many findings their PR produces, so neither the volume of findings nor waivers can push a rule out. The system protects its own credibility, and attackers can't spend it.

**Exceptions are first-class.** An exception covers one rule plus a path pattern. It records an owner, a reason and an expiry date. A Durable Object alarm expires it on time, and the rule applies again from the next PR. Nothing is waived forever by accident.

## Rule language

The compiler is told to choose deterministic kinds whenever possible, because deterministic rules are fast, free and exact. The LLM kind is the fallback for rules that need judgement.

| kind | checks | example standard |
|---|---|---|
| `forbid_pattern` | a regex on **added** lines, within path globs | "Never log a token or a key." |
| `require_companion` | if files matching A change, files matching B must change too | "A migration ships with a test." |
| `limit` | size budgets: added lines per file, files per PR | "Keep PRs reviewable: under 40 files." |
| `llm_check` | a yes/no question per matching hunk, answered by the LLM | "Errors are handled, not swallowed." |

**An `llm_check` finding must quote the diff.** The judge returns the exact added line it objects to, and Codex Guard checks that line exists in the hunk. If it does not, the finding is dropped. This is the same rule as for compile: no evidence, no finding.

## Architecture (all Cloudflare)

```
GitHub ──webhook (HMAC)──▶ Worker ──▶ PrCheckWorkflow ──▶ RepoGuard agent (DO + SQLite)
                             │                 │                    ▲
Browser (React UI) ──WS──────┘                 └── GitHub API       │
                                         ReplayWorkflow ────────────┘
                              Workers AI: Llama 3.3 70B (compile, llm_check), Mistral Small 3.1 (chat)
```

- **`RepoGuard` agent**, one Durable Object per repository (Agents SDK `AIChatAgent`). It holds all state in its own SQLite: rules and their lifecycle, replay runs and labelled hits, findings, exceptions and an append-only audit log. It serves the chat, pushes live state to the UI over WebSocket, and runs the exception-expiry alarm.
- **`ReplayWorkflow`.** Durable, retried steps, one per PR, so a 50-PR replay survives GitHub rate limits and restarts. Results go back to the agent over RPC.
- **`PrCheckWorkflow`.** Started by the GitHub webhook. It fetches the PR files, evaluates enforced and shadow rules with active exceptions applied, records findings, and (for enforced rules only) posts one review comment and a commit status.
- **Workers AI.** Llama 3.3 70B compiles the standards and judges `llm_check` hunks; Mistral Small 3.1 drives the chat, because it calls tools reliably. Both ids are configurable, and the choice was measured (README, "Model choice").
- **UI.** React, served as Workers static assets. A rule board by lifecycle stage, a rule detail with replay evidence and label buttons, exceptions with their countdown, and the chat agent beside it.

## The chat agent

Engineers talk to it in plain language:

- "Why did PR #812 fail?" It explains the finding, the quoted line and the standard it comes from.
- "Turn 'never log tokens' into a rule and test it." It drafts the rule and starts a replay.
- "Exempt `legacy/` from no-any until 31 January, we're migrating it." It proposes an exception.
- "Which rules are noisiest?" It answers from the measured precision and waiver rates.

**Every change goes through a person.** Tools that change state (promote, grant an exception, draft a rule) use the Agents SDK's human-approval step, so the agent proposes and a person clicks Approve.

## Safety

- **PR content is untrusted input.** Diffs reach the LLM as data inside a random nonce fence that changes on every call, outputs are schema-validated, and evidence must match the diff verbatim. Nothing the model returns can change a rule's lifecycle; only approved tools can. Model text is neutralised before it reaches a GitHub comment, and the chat UI loads no remote images and links only into GitHub.
- **Every change has a verified name on it.** The UI and agent sit behind Cloudflare Access. The Access JWT is verified on every connection, and the audit log records that person. Cross-origin WebSocket upgrades are refused, and an unconfigured deployment refuses every connection.
- **Only GitHub can make it post.** Checks started from the UI or chat record findings and never post. Posting happens only on the signed-webhook path, and only for repositories on `ALLOWED_REPOS`.
- **Not seen means not passed.** A file without a diff, a PR past GitHub's file listing, a spent judge budget, a model that failed to answer, a capped rule or an unreadable pattern each produce a "not fully checked" finding. On an enforced rule it blocks; it never counts as replay evidence.
- **The webhook is verified.** HMAC-SHA256 over the raw body, compared in constant time; anything unsigned is rejected.
- **Secrets stay in the Worker.** The GitHub token and webhook secret are Worker secrets and never enter a prompt.
- **One commit, one verdict.** A check evaluates the exact commit the webhook named. If the PR moves while its files are read, the read is retried; if it has moved past that commit, the check stops without posting and the newer commit's own check takes over.
- **Regex safety.** Patterns run on RE2 (RE2JS), which matches in linear time by construction, so no model-written pattern can backtrack on a hostile line. RE2 refuses lookaround and backreferences, so such a pattern is rejected when the rule is saved; a stored pattern that can't compile fails closed.

## Non-goals

- Replacing human review. Codex Guard handles the checkable part of the standards so reviewers can spend their time on design.
- A general linter. Rules come from the written standards, each with a citation.
- Per-repo roles. Anyone the Access policy admits can govern the repositories on `ALLOWED_REPOS`; routing approvals by `CODEOWNERS` is the next step.

## How we know it works

- **Unit tests** for the engine and the security boundaries: the diff parser, each rule kind, exceptions, the promotion gate, auto-demote, Access JWT verification and the fail-closed paths.
- **End to end on real repositories:** connect, replay, label, every gate refusal, override, a live check and an exception, with results cross-checked through the GitHub API.
- **Evals** (`npm run eval`): labelled fixtures for the compiler (does each standard become the right rule kind with a valid citation?) and the judge (precision and recall on labelled hunks), run against the real model.
