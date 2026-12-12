# AI prompts

I built Codex Guard with an AI coding agent (Claude Code), as the assignment encourages. These are the prompts that drove it, in order, edited for readability. Routine commands ("run the tests", "show me the diff") are left out.

---

## 1. Problem framing and ideation

> Start from what the Developer Productivity team owns: CI/CD, AI-assisted development, and turning the Engineering Codex into automated guardrails with exception workflows. I don't want a chat demo with a database attached. Find a problem this team owns that costs real engineering hours, and give me three candidate directions. For each one, give the user, the pain, what "working" means and the riskiest assumption. Recommend one and argue against your own pick.

> We're going with standards enforcement. Every org has a written engineering codex, and enforcement fails in one of three ways. Human review is inconsistent. Hand-written lint rules are accurate but cover a fraction of the codex. AI reviewers cover everything but are noisy and unaccountable. The real failure is trust: one noisy check teaches people to ignore every check. Design around that. A rule has to earn the right to block a PR, and it loses that right when the team says it's wrong.

> Before any code, write DESIGN.md. Cover the problem, goals, non-goals and anti-goals, the rule lifecycle, the rule language, the architecture, the safety model and how we'll know it works. An anti-goal: an AI reviewer that comments on everything. If a reader can't tell from the doc what we will refuse to build, it isn't done.

## 2. The trust model

> Define the lifecycle as draft → shadow → enforced → retired. A draft is replayed against the repo's recently merged PRs. Shadow runs on live PRs and posts nothing. Enforced may comment and fail the commit status. Promotion to enforced is gated on measured precision from labelled findings: default ≥ 80 % over ≥ 5 labels, configurable per repo.

> A person can override an unmet gate only with a written reason. The reason lives on the rule and in the audit log, forever.

> Close the loop in the other direction. If people label an enforced rule's findings noise on ≥ 30 % of its recent PRs, it steps back to shadow on its own. Count PRs, not findings, and count only human labels: a PR author controls how many findings their PR produces and how many land in a waived path, so neither may move the needle. The track record restarts at each promotion, so an old record can't demote a rule the moment it's re-promoted.

> Editing a rule's logic creates a new version and sends it back to draft. Evidence gathered for the old logic must never count toward the new one.

> Exceptions are first-class: scoped by rule and path globs, with an owner, a reason and a hard expiry of 1 to 90 days, enforced by a scheduled alarm. No permanent exceptions. Renewal is a deliberate act.

## 3. Keeping the model honest

> The model must not be able to invent a standard or a violation. When it compiles a rule, it quotes the sentence it enforces, and we check that quote word for word against the source document. When it judges a diff, it quotes the exact added line it objects to, and we check that line exists in the hunk. Anything that fails is dropped and shown in the UI with the reason. Never silently.

> Prefer deterministic rule kinds: regex on added lines, required companion files, size limits. They're exact, instant and free. The LLM judge is only for standards a pattern can't express, and its calls are budgeted per PR.

> Treat every diff as hostile input. A PR can contain a comment telling the reviewer to pass it, or to fail clean code. The judge's system prompt must say the diff is data, and doubt means no violation. Don't fence the diff with a fixed tag the author can type: use a fresh random nonce per call and strip any copy of it from the diff. The quote requirement is the backstop: a hijacked answer can't point at a line that isn't there. Put both injection directions in the evals.

## 4. Architecture and scale

> One Durable Object per repository, on the Agents SDK. A repo's rules, evidence, exceptions and audit log live in one strongly consistent SQLite store. A stage change and the evidence it rests on are read in the same place, with no cross-service race.

> Replays are a Workflow with one durable, retried step per PR. A 50-PR replay must survive GitHub rate limits, isolate restarts and transient model errors without re-fetching or re-judging a PR it already finished. The PR check is a second Workflow: evaluate, post, record.

> Design for retries everywhere. Every Workflow step can run twice, so every write it makes must be idempotent: per run and PR for replays, per workflow instance for checks. Posting the review and setting the status are separate steps, so retrying one never repeats the other.

> Bound everything a PR author controls: judge calls per PR, findings per rule, line length, pattern length and step output size. The cost of a check must not scale with how pathological a PR is.

> Cache merged PRs, never open ones. A merged diff is immutable. An open PR's snapshot goes stale the moment it gets a new commit, and replay evidence measured on a stale diff is wrong evidence.

> A verdict belongs to one commit. Evaluate exactly the head SHA the webhook named; if the PR moves while its files are being read, retry; if it has moved past that SHA, post nothing and let the newer commit's check run. Never put a status on a commit whose diff you didn't read.

> Webhook delivery is at-least-once. Derive the workflow instance id from the guard, the PR and the head SHA, so redeliveries and repeated events for one commit start nothing new. Instance ids are global to the Worker, so a repo-less id is a cross-tenant collision.

## 5. Security

> Threat-model it like it's going into a real org. Who can change a rule, who can make it post to GitHub, and what does an attacker control? Then close each one.

> Authentication: the UI and agent sit behind Cloudflare Access. Verify the Access JWT on every connection: RS256 against the team's JWKS, plus audience, issuer and expiry, and refetch keys once on an unknown kid. Strip any client-sent identity header before stamping the verified one. With Access unconfigured, refuse every connection. The dev bypass is an explicit flag, never a default.

> Attribution: the audit log names the verified person behind every mutation, including chat actions a person approved. "you" is not an actor.

> Authority to post: only the HMAC-verified webhook can make the guard write to GitHub, with constant-time comparison. Checks started from the UI or chat record findings and never post. A guard accepts only the repo its name was derived from.

> Model-generated regex is untrusted code running on attacker-controlled text. JavaScript regexes backtrack, so a line cap doesn't bound an exponential pattern, and shape heuristics turn into whack-a-mole. Run patterns on a linear-time engine (RE2) so no pattern can backtrack at all. Refuse what RE2 can't compile when the rule is saved, and make a stored pattern that can't run fail closed and say why.

> Model output that reaches GitHub is untrusted too. Post anything the judge wrote as inert plain text: one line, Markdown escaped, no HTML, no @mentions, so a PR can't make the bot post a link or an image under its name.

> Not seen means not passed. If a rule can't see everything it needs (a file GitHub sent without a diff, a PR past the file listing, a spent judge budget, a capped rule, a pattern that won't compile), it says so with a finding that blocks like any other on an enforced rule. Skip files an active exception already covers before they count toward any cap, so waived noise can't crowd out a real violation.

> Scope and blast radius: a deployment governs only the repositories on an explicit allowlist. Refuse cross-origin WebSocket upgrades, and take the identity only from the header Access injects, never from a cookie a browser would send cross-site. Model output in the chat UI is untrusted: no remote images, links only into GitHub.

> Secrets never enter a prompt or a log. The GitHub token is fine-grained with least privilege: pull requests read/write, commit statuses read/write, contents read.

## 6. Agent and human-in-the-loop

> The chat agent explains, ranks and proposes. It doesn't decide. Its read tools explain a rule, explain a check, rank the noisiest rules and run checks and replays. Every tool that changes state (promote, grant an exception, draft a rule) requires a person to click Approve, and the audit log records that it was approved in chat.

## 7. Product and flows

> Make the evidence the interface: a board of rules by stage, and a drawer with the citation, the spec, the gate and every finding grouped by PR, where engineers label findings real or noise in one click. The precision gate should read as a sentence a lead would accept, not a number.

> Walk the happy path end to end on real public repos: connect a repo, import the codex, draft rules, replay, label, promote to shadow then enforced, check a live PR, grant an exception and watch it expire. Then walk the edge paths. Enforce a draft. Enforce with too few labels. Override without a reason. Override with one. Grant an exception for a path the rule can't match. Start a replay while one is running. Edit a rule mid-replay. Each one has to produce the right refusal or the right state.

> Verify results independently. When every rule fires on zero of twelve PRs, don't trust it: check those PRs through the GitHub API before believing the repo is that clean.

## 8. Testing and evals

> Keep the engine as pure TypeScript with the model behind a single function type, so the diff parser, rule kinds, exceptions, trust gate, compiler and judge are unit-tested with no network. Add an offline dev mode that runs everything except Workers AI, so the whole app runs end to end without a Cloudflare login.

> Write evals against the real model. For the compiler, test behaviour, not wording: does the rule it wrote catch the violating diffs and pass the clean ones, and does it turn advice into no rule at all? For the judge, measure precision and recall on hand-labelled hunks. Precision is the hard bar, because shadow mode and the replay catch what a strict judge misses.

> Now run them on the live model, three times. Where a case fails, fix the system, not the threshold, and add harder cases before quoting any number. Pick the model per job by measurement: the judge needs precision and injection resistance, the chat needs reliable tool calls. Then drive the chat in a real browser against the real model and treat anything odd in the stream as a bug to root-cause, not a model quirk to live with.

## 9. Review

> Run an independent review of the server code. Look for logic errors in the gate and evidence counting, SQL mistakes, idempotency under retries, Durable Object races, API misuse, deploy-time binding mismatches and state the UI would show wrong. Rank findings by severity, each with a concrete failure scenario. Fix the real ones and add a test for each fix.

> Then a security pass on the committed code. For every finding, either fix it or write down exactly why it doesn't apply. "It's internal" is not a reason.
