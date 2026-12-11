import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import { NonRetryableError } from "cloudflare:workflows";
import type { RepoGuard } from "./agent";
import { evaluatePullRequest, evaluateRule, judgeShare } from "./engine/evaluate";
import { makeJudge } from "./engine/judge";
import { DEFAULT_MODEL, workersAi } from "./engine/llm";
import type { Finding, PullRequest } from "./engine/rules";
import { GitHub, GitHubError } from "./github";

const retry = { retries: { limit: 4, delay: "20 seconds" as const, backoff: "exponential" as const }, timeout: "5 minutes" as const };

async function loadPr(agent: RepoGuard | { getCachedPr: RepoGuard["getCachedPr"]; putCachedPr: RepoGuard["putCachedPr"] }, gh: GitHub, repo: string, n: number, fresh = false): Promise<PullRequest> {
  if (!fresh) {
    const cached = await agent.getCachedPr(n);
    if (cached) return JSON.parse(cached) as PullRequest;
  }
  try {
    const pr = await gh.getPull(repo, n);
    // Only merged PRs are cached: they no longer change, so a replay can trust them. An open PR's
    // snapshot from a check would go stale the moment it gets a new commit.
    if (!fresh) await agent.putCachedPr(n, JSON.stringify(pr));
    return pr;
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 404 || e.status === 422)) throw new NonRetryableError(e.message);
    throw e;
  }
}

/**
 * Replay rules over the repo's most recently merged PRs. One durable step per
 * PR, so a long replay survives rate limits and restarts and never fetches or
 * judges the same PR twice.
 */
export class ReplayWorkflow extends AgentWorkflow<RepoGuard, { runId: string; repo: string; ruleIds: string[]; count: number }> {
  async run(event: AgentWorkflowEvent<{ runId: string; repo: string; ruleIds: string[]; count: number }>, step: AgentWorkflowStep) {
    const { runId, repo, ruleIds, count } = event.payload;
    const gh = new GitHub(this.env.GITHUB_TOKEN);
    try {
      const numbers = await step.do("list merged PRs", retry, () => gh.listMergedPulls(repo, count));
      await step.do("plan", () => this.agent.replayPlanned(runId, numbers.length));

      for (const n of numbers) {
        await step.do(`replay PR #${n}`, retry, async () => {
          const ctx = await this.agent.getEvaluationContext({ ruleIds });
          const pr = await loadPr(this.agent, gh, repo, n);
          const judge = makeJudge(workersAi(this.env.AI, this.env.RULE_MODEL || DEFAULT_MODEL));
          const share = judgeShare(ctx.rules, 12);
          const results: Array<{ ruleId: string; version: number; findings: Finding[] }> = [];
          for (const rule of ctx.rules) {
            // "Not fully checked" says nothing about the rule's precision: replay evidence is real findings only.
            const findings = (await evaluateRule(rule, pr, { judge, judgeBudget: { left: share } })).filter((f) => !f.incomplete);
            results.push({ ruleId: rule.id, version: ctx.versions[rule.id], findings });
          }
          await this.agent.recordReplayPr(runId, { number: pr.number, title: pr.title }, results);
          return results.reduce((s, r) => s + r.findings.length, 0);
        });
      }
      await step.do("finish", () => this.agent.finishReplay(runId));
    } catch (e) {
      await step.do("record failure", () => this.agent.finishReplay(runId, (e as Error).message.slice(0, 300)));
      throw e;
    }
  }
}

/**
 * Check one PR: enforced rules can block it, shadow rules only record.
 * Started by the GitHub webhook, or by hand from the UI or the chat.
 */
type CheckParams = { repo: string; prNumber: number; post: boolean; headSha?: string };

export class PrCheckWorkflow extends AgentWorkflow<RepoGuard, CheckParams> {
  async run(event: AgentWorkflowEvent<CheckParams>, step: AgentWorkflowStep) {
    const { repo, prNumber, post, headSha } = event.payload;
    const gh = new GitHub(this.env.GITHUB_TOKEN);

    if (post && this.env.GITHUB_TOKEN && headSha) {
      // A required check shows as pending at once, not missing, until the verdict lands.
      await step
        .do("set pending", retry, async () => {
          await gh.setStatus(repo, headSha, "pending", "Checking against the Codex");
        })
        .catch(() => undefined);
    }

    const outcome = await step.do("evaluate", retry, async () => {
      const ctx = await this.agent.getEvaluationContext({ stages: ["shadow", "enforced"] });
      const pr = await loadPr(this.agent, gh, repo, prNumber, true);
      // The webhook named a commit. If the PR has moved past it, this check is superseded: the newer
      // commit's webhook runs its own. Never post a verdict on one commit from another commit's diff.
      if (headSha && pr.headSha !== headSha) return null;
      const judge = makeJudge(workersAi(this.env.AI, this.env.RULE_MODEL || DEFAULT_MODEL));
      const { standing, waived } = await evaluatePullRequest(ctx.rules, pr, ctx.exceptions, Date.now(), { judge, maxJudgeCalls: 40 });
      const stages = Object.fromEntries(ctx.rules.map((r) => [r.id, r.stage]));
      const meta = Object.fromEntries(ctx.rules.map((r) => [r.id, { title: r.title, citation: r.citation, severity: r.severity }]));
      return {
        pr: { number: pr.number, title: pr.title, url: pr.url, headSha: pr.headSha, author: pr.author },
        standing,
        waived,
        stages,
        versions: ctx.versions,
        meta,
        blocking: standing.filter((f) => stages[f.ruleId] === "enforced" && meta[f.ruleId]?.severity === "error").length
      };
    });

    if (!outcome) return { superseded: true };
    const enforced = outcome.standing.filter((f) => outcome.stages[f.ruleId] === "enforced");
    const blocking = enforced.filter((f) => outcome.meta[f.ruleId]?.severity === "error");

    let posted = false;
    if (post && this.env.GITHUB_TOKEN) {
      // Each GitHub write is its own step, so a retried status never re-posts the review. A failure
      // here must not lose the check: it is recorded either way, as not posted.
      try {
        if (enforced.length) {
          await step.do("post review", retry, async () => {
            const inline = enforced.filter((f) => f.line).map((f) => ({ path: f.path, line: f.line as number, body: comment(f, outcome.meta[f.ruleId]) }));
            await gh.postReview(repo, prNumber, outcome.pr.headSha, summaryBody(enforced, outcome.meta, outcome.waived.length), inline);
          });
        }
        await step.do("set status", retry, async () => {
          await gh.setStatus(
            repo,
            outcome.pr.headSha,
            blocking.length ? "failure" : "success",
            blocking.length
              ? `${blocking.length} standard${blocking.length === 1 ? "" : "s"} not met`
              : enforced.length
                ? `${enforced.length} warning${enforced.length === 1 ? "" : "s"}`
                : "All enforced standards met"
          );
        });
        posted = true;
      } catch (e) {
        console.error("posting to GitHub failed", (e as Error).message);
      }
    }

    await step.do("record", () => this.agent.recordCheck(outcome.pr, outcome, posted, event.instanceId));
    return { blocking: blocking.length, enforced: enforced.length, shadow: outcome.standing.length - enforced.length, waived: outcome.waived.length };
  }
}

/** A judge's explanation is shaped by the diff it read: no @mentions, no HTML. */
function untrusted(s: string) {
  return s.replace(/@/g, "@\u200b").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function comment(f: Finding, meta?: { title: string; citation: string }) {
  return `**${meta?.title ?? f.ruleId}** (${f.ruleId})\n\n${untrusted(f.message)}\n\n> ${meta?.citation ?? ""}\n\nNeed an exception? Ask Codex Guard with the rule id, a path pattern and a reason.`;
}

function summaryBody(enforced: Finding[], meta: Record<string, { title: string; citation: string; severity: string }>, waived: number) {
  const byRule = new Map<string, Finding[]>();
  for (const f of enforced) byRule.set(f.ruleId, [...(byRule.get(f.ruleId) ?? []), f]);
  const lines = [...byRule].map(([id, fs]) => `- **${id} ${meta[id]?.title ?? ""}** (${meta[id]?.severity}): ${fs.length} finding${fs.length === 1 ? "" : "s"}\n  > ${meta[id]?.citation ?? ""}`);
  return `### Codex Guard\n\n${lines.join("\n")}${waived ? `\n\n${waived} finding${waived === 1 ? "" : "s"} waived by active exceptions.` : ""}\n\n<sub>Every rule here was replayed against this repo's history and reached its precision bar before it was allowed to comment.</sub>`;
}
