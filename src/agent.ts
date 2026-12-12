import { callable, getCurrentAgent, type Connection, type ConnectionContext, type Schedule } from "agents";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { createWorkersAI } from "workers-ai-provider";
import { convertToModelMessages, pruneMessages, stepCountIs, streamText, tool } from "ai";
import { withDedupedStream } from "./ai-binding";
import { z } from "zod";
import { compileStandards } from "./engine/compile";
import { canPromote, DEFAULT_POLICY, precision, shouldDemote, type Label, type Policy } from "./engine/lifecycle";
import { DEFAULT_MODEL, normalizeText, workersAi } from "./engine/llm";
import { exceptionGlobs } from "./engine/evaluate";
import { describeSpec, RuleStage, validateSpec, type Exception, type Finding, type Rule, type RuleSpec } from "./engine/rules";
import { USER_HEADER } from "./auth";
import { isRepoName, repoAllowed } from "./github";
import { agentNameFor, type AgentState, type AuditRow, type CheckRow, type HitRow, type RuleCard, type RuleDetail } from "./shared";

const NEXT: Record<RuleStage, RuleStage | null> = { draft: "shadow", shadow: "enforced", enforced: null, retired: "draft" };
const DAY = 86_400_000;

type RuleRow = {
  id: string;
  title: string;
  citation: string;
  section: string;
  severity: "error" | "warning";
  spec: string;
  stage: RuleStage;
  version: number;
  override_reason: string | null;
  enforced_at: number | null;
  created_at: number;
  updated_at: number;
};

/**
 * One RepoGuard per repository. It owns the rules and every piece of evidence
 * about them, talks to engineers in chat, and is the only place a rule's stage
 * can change.
 */
export class RepoGuard extends AIChatAgent<Env, AgentState> {
  maxPersistedMessages = 200;

  initialState: AgentState = {
    repo: null,
    policy: DEFAULT_POLICY,
    replayCount: 30,
    hasToken: false,
    standards: null,
    compile: { status: "idle", message: "", rejected: [] },
    rules: [],
    exceptions: [],
    checks: [],
    runs: [],
    audit: []
  };

  async onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS rules (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, citation TEXT NOT NULL, section TEXT NOT NULL,
      severity TEXT NOT NULL, spec TEXT NOT NULL, stage TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      override_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS replay_runs (
      id TEXT PRIMARY KEY, rule_ids TEXT NOT NULL, versions TEXT NOT NULL, status TEXT NOT NULL,
      prs_total INTEGER NOT NULL DEFAULT 0, prs_done INTEGER NOT NULL DEFAULT 0, error TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER)`;
    this.sql`CREATE TABLE IF NOT EXISTS replay_scans (
      run_id TEXT NOT NULL, rule_id TEXT NOT NULL, rule_version INTEGER NOT NULL, pr_number INTEGER NOT NULL,
      flagged INTEGER NOT NULL, PRIMARY KEY (run_id, rule_id, pr_number))`;
    this.sql`CREATE TABLE IF NOT EXISTS hits (
      id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id TEXT NOT NULL, rule_version INTEGER NOT NULL,
      source TEXT NOT NULL, stage_at_time TEXT NOT NULL, run_id TEXT, pr_number INTEGER NOT NULL, pr_title TEXT,
      path TEXT NOT NULL, line INTEGER, evidence TEXT NOT NULL, message TEXT NOT NULL,
      label TEXT, labeled_by TEXT, labeled_at INTEGER, waived_by TEXT, created_at INTEGER NOT NULL)`;
    this.sql`CREATE INDEX IF NOT EXISTS hits_rule ON hits (rule_id, rule_version, source)`;
    this.sql`CREATE TABLE IF NOT EXISTS exceptions (
      id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, paths TEXT NOT NULL, owner TEXT NOT NULL, reason TEXT NOT NULL,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER, expired_at INTEGER)`;
    this.sql`CREATE TABLE IF NOT EXISTS checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, pr_number INTEGER NOT NULL, pr_title TEXT, url TEXT, sha TEXT,
      author TEXT, verdict TEXT NOT NULL, enforced INTEGER NOT NULL, shadow INTEGER NOT NULL, waived INTEGER NOT NULL,
      posted INTEGER NOT NULL, created_at INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS pr_cache (number INTEGER PRIMARY KEY, body TEXT NOT NULL, cached_at INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
    // One row per PR a replay run has recorded, so a retried step never counts a PR twice.
    this.sql`CREATE TABLE IF NOT EXISTS replay_prs (run_id TEXT NOT NULL, pr_number INTEGER NOT NULL, PRIMARY KEY (run_id, pr_number))`;
    // Columns added after the first build: CREATE TABLE IF NOT EXISTS won't add them to an existing guard.
    this.addColumn("rules", "enforced_at INTEGER");
    this.addColumn("checks", "instance_id TEXT");
    this.sql`CREATE UNIQUE INDEX IF NOT EXISTS checks_instance ON checks (instance_id)`;
    this.refresh();
  }

  private addColumn(table: "rules" | "checks", column: string) {
    const name = column.split(" ")[0];
    const cols = this.ctx.storage.sql.exec(`PRAGMA table_info(${table})`).toArray() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === name)) this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
  }

  /** The router's auth hook stamped a verified identity on the upgrade request; keep it on the connection. */
  async onConnect(connection: Connection, ctx: ConnectionContext) {
    connection.setState({ user: ctx.request.headers.get(USER_HEADER) ?? "unknown" });
    return super.onConnect(connection, ctx);
  }

  /** The person behind the current call, for the audit log. */
  private actor(fallback = "codex-guard"): string {
    const { connection } = getCurrentAgent();
    return (connection?.state as { user?: string } | null)?.user ?? fallback;
  }

  // ── Setup ────────────────────────────────────────────────────────────

  @callable()
  async connectRepo(repo: string) {
    if (!isRepoName(repo)) throw new Error("Use the owner/name form, e.g. cloudflare/workers-sdk.");
    // A guard's name is derived from its repo: a guard can only ever watch the repo it is named after.
    if (agentNameFor(repo) !== this.name) throw new Error("This guard belongs to a different repository.");
    if (!repoAllowed(repo, this.env)) throw new Error(`${repo} is not on this deployment's ALLOWED_REPOS list.`);
    const current = this.setting("repo");
    if (current && current.toLowerCase() !== repo.toLowerCase()) throw new Error(`This guard already watches ${current}.`);
    if (!current) this.setSetting("repo", repo);
    this.log(this.actor(), "connected", repo);
    this.refresh();
  }

  @callable()
  async setPolicy(policy: Partial<Policy> & { replayCount?: number }) {
    const next = { ...this.policy(), ...policy };
    if (next.minPrecision <= 0 || next.minPrecision > 1 || next.demoteNoiseRate <= 0 || next.demoteNoiseRate > 1) {
      throw new Error("Rates are between 0 and 1.");
    }
    if (!(Number.isInteger(next.minLabels) && next.minLabels >= 1 && Number.isInteger(next.demoteMinSample) && next.demoteMinSample >= 1)) {
      throw new Error("Label counts are whole numbers of at least 1.");
    }
    this.setSetting("policy", JSON.stringify(next));
    if (policy.replayCount) this.setSetting("replayCount", String(Math.min(100, Math.max(5, policy.replayCount))));
    this.log(this.actor(), "changed policy", JSON.stringify(policy));
    this.refresh();
  }

  /** Read the standards and draft rules from them. Runs in the background. */
  @callable()
  async importStandards(markdown: string) {
    if (markdown.trim().length < 20) throw new Error("Paste the standards document first.");
    if (markdown.length > 60_000) throw new Error("Keep the standards under 60,000 characters.");
    this.setSetting("standards", markdown);
    this.setCompile({ status: "running", message: "Reading the standards…", rejected: [] });
    await this.queue("runCompile", { markdown });
  }

  async runCompile({ markdown }: { markdown: string }) {
    try {
      const { rules, rejected, sections } = await compileStandards(this.llm(), markdown);
      const now = Date.now();
      const existing = new Set(this.sql<{ citation: string }>`SELECT citation FROM rules`.map((r) => normalizeText(r.citation)));
      let added = 0;
      for (const r of rules) {
        if (existing.has(normalizeText(r.citation))) continue;
        this.insertRule({ ...r, stage: "draft" }, now);
        added++;
      }
      this.setCompile({
        status: "done",
        message: `Read ${sections} sections and drafted ${added} rule${added === 1 ? "" : "s"}.${rejected.length ? ` Dropped ${rejected.length} proposal${rejected.length === 1 ? "" : "s"}, listed below.` : ""}`,
        rejected
      });
      this.log("codex-guard", "compiled standards", `${added} drafts, ${rejected.length} dropped`);
    } catch (e) {
      this.setCompile({ status: "error", message: (e as Error).message, rejected: [] });
    }
    this.refresh();
  }

  // ── Rules ────────────────────────────────────────────────────────────

  private insertRule(r: { title: string; citation: string; section: string; severity: "error" | "warning"; spec: RuleSpec; stage: RuleStage }, now = Date.now()) {
    const n = (this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM rules`[0]?.n ?? 0) + 1;
    let id = `R${n}`;
    while (this.sql`SELECT id FROM rules WHERE id = ${id}`.length) id = `R${Number(id.slice(1)) + 1}`;
    this.sql`INSERT INTO rules (id, title, citation, section, severity, spec, stage, version, created_at, updated_at)
      VALUES (${id}, ${r.title}, ${r.citation}, ${r.section}, ${r.severity}, ${JSON.stringify(r.spec)}, ${r.stage}, 1, ${now}, ${now})`;
    return id;
  }

  /** A person (or the chat agent, after approval) writes a rule by hand. Same citation check as the compiler. */
  @callable()
  async addRule(input: { title: string; citation: string; severity?: "error" | "warning"; spec: unknown }) {
    const standards = this.setting("standards") ?? "";
    if (!normalizeText(standards).includes(normalizeText(input.citation)) || input.citation.trim().length < 8) {
      throw new Error("The citation must be a sentence from the standards, copied exactly.");
    }
    const spec = validateSpec(input.spec);
    if (!spec.ok) throw new Error(`Invalid rule: ${spec.error}`);
    const id = this.insertRule({
      title: input.title.slice(0, 120),
      citation: input.citation.trim(),
      section: "Added by hand",
      severity: input.severity ?? "warning",
      spec: spec.spec,
      stage: "draft"
    });
    this.log(this.actor(), "added rule", `${id} ${input.title}`);
    this.refresh();
    return id;
  }

  /** Editing a rule makes it a new version: old evidence no longer counts and it starts again as a draft. */
  @callable()
  async editRule(ruleId: string, patch: { title?: string; severity?: "error" | "warning"; spec?: unknown }) {
    const rule = this.ruleRow(ruleId);
    let spec = rule.spec;
    if (patch.spec !== undefined) {
      const v = validateSpec(patch.spec);
      if (!v.ok) throw new Error(`Invalid rule: ${v.error}`);
      spec = JSON.stringify(v.spec);
    }
    const changedLogic = spec !== rule.spec;
    this.sql`UPDATE rules SET title = ${patch.title ?? rule.title}, severity = ${patch.severity ?? rule.severity},
      spec = ${spec}, version = ${changedLogic ? rule.version + 1 : rule.version},
      stage = ${changedLogic ? "draft" : rule.stage}, updated_at = ${Date.now()} WHERE id = ${ruleId}`;
    this.log(this.actor(), changedLogic ? "edited rule (new version, back to draft)" : "renamed rule", ruleId);
    this.refresh();
  }

  @callable()
  async promote(ruleId: string, to: RuleStage, overrideReason?: string, via?: string) {
    const actor = via ? `${this.actor()} (${via})` : this.actor();
    const rule = this.ruleRow(ruleId);
    const gate = canPromote(rule.stage, to, this.evidence(rule), this.policy());
    const override = overrideReason?.trim();
    if (!gate.allowed) {
      if (!(gate.overridable && override && override.length >= 10)) {
        throw new Error(gate.overridable ? `${gate.reason} To promote anyway, give a reason of at least 10 characters.` : gate.reason);
      }
    }
    const now = Date.now();
    // The demotion track record starts fresh at each promotion to enforced.
    this.sql`UPDATE rules SET stage = ${to}, override_reason = ${gate.allowed ? null : override ?? null},
      enforced_at = ${to === "enforced" ? now : rule.enforced_at}, updated_at = ${now} WHERE id = ${ruleId}`;
    this.log(actor, `moved ${ruleId} ${rule.stage} → ${to}`, gate.allowed ? gate.reason : `Override: ${override}`);
    this.refresh();
    return { ok: true, reason: gate.allowed ? gate.reason : `Overridden: ${override}` };
  }

  @callable()
  async getRuleDetail(ruleId: string): Promise<RuleDetail> {
    const rule = this.ruleRow(ruleId);
    const hits = this.sql<HitRow>`SELECT id, source, stage_at_time AS stageAtTime, pr_number AS prNumber, pr_title AS prTitle,
      path, line, evidence, message, label, waived_by AS waivedBy, created_at AS createdAt
      FROM hits WHERE rule_id = ${ruleId} AND rule_version = ${rule.version} ORDER BY id DESC LIMIT 200`;
    return { rule: this.card(rule), spec: JSON.parse(rule.spec) as RuleSpec, hits, repo: this.setting("repo") };
  }

  // ── Evidence ─────────────────────────────────────────────────────────

  @callable()
  async labelHit(hitId: number, label: Label | null) {
    const actor = this.actor();
    const hit = this.sql<{ rule_id: string }>`SELECT rule_id FROM hits WHERE id = ${hitId}`[0];
    if (!hit) throw new Error("No such finding.");
    this.sql`UPDATE hits SET label = ${label}, labeled_by = ${label ? actor : null}, labeled_at = ${label ? Date.now() : null} WHERE id = ${hitId}`;
    this.checkDemotion(hit.rule_id);
    this.refresh();
  }

  @callable()
  async startReplay(ruleIds: string[]) {
    const repo = this.requireRepo();
    const rules = ruleIds.map((id) => this.ruleRow(id)).filter((r) => r.stage !== "retired");
    if (rules.length === 0) throw new Error("Pick at least one rule.");
    // A run that has been "running" for 6 hours died somewhere we couldn't see: close it so it stops blocking.
    this.sql`UPDATE replay_runs SET status = 'error', error = 'Timed out', finished_at = ${Date.now()}
      WHERE status = 'running' AND started_at < ${Date.now() - 6 * 3_600_000}`;
    const busy = this.sql<{ id: string }>`SELECT id FROM replay_runs WHERE status = 'running'`;
    if (busy.length) throw new Error("A replay is already running. Wait for it to finish.");
    const runId = crypto.randomUUID();
    this.sql`INSERT INTO replay_runs (id, rule_ids, versions, status, started_at)
      VALUES (${runId}, ${JSON.stringify(rules.map((r) => r.id))}, ${JSON.stringify(rules.map((r) => r.version))}, 'running', ${Date.now()})`;
    // Fresh replay for these versions: earlier replay hits for them are superseded.
    for (const r of rules) {
      this.sql`DELETE FROM hits WHERE rule_id = ${r.id} AND rule_version = ${r.version} AND source = 'replay' AND label IS NULL`;
    }
    try {
      await this.runWorkflow("REPLAY_WORKFLOW", { runId, repo, ruleIds: rules.map((r) => r.id), count: this.replayCount() }, { id: runId });
    } catch (e) {
      await this.finishReplay(runId, `Could not start: ${(e as Error).message.slice(0, 200)}`);
      throw e;
    }
    this.log(this.actor(), "started replay", `${rules.map((r) => r.id).join(", ")} over ${this.replayCount()} merged PRs`);
    this.refresh();
    return runId;
  }

  /** A check started by a person or the chat: records findings, never posts to GitHub. */
  @callable()
  async checkPullRequest(prNumber: number) {
    const repo = this.requireRepo();
    if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error("Give a PR number.");
    const id = await this.runWorkflow("PR_CHECK_WORKFLOW", { repo, prNumber, post: false });
    this.log(this.actor(), "started a check", `PR #${prNumber}`);
    return id;
  }

  /** Only the Worker's verified webhook calls this (not callable from a client), so only GitHub can make the guard post. */
  async startWebhookCheck(repo: string, prNumber: number, headSha: string): Promise<boolean> {
    if (this.setting("repo")?.toLowerCase() !== repo.toLowerCase()) return false;
    const live = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM rules WHERE stage IN ('shadow', 'enforced')`[0]?.n ?? 0;
    if (live === 0) return false;
    // One check per PR head: GitHub redeliveries and repeated events for the same commit start nothing new.
    // Workflow instance ids are shared by every repo on this Worker, so the id names the guard too.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${this.name}:${prNumber}:${headSha}`));
    const id = `pr-${prNumber}-${[...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    try {
      await this.runWorkflow("PR_CHECK_WORKFLOW", { repo, prNumber, post: !!this.env.GITHUB_TOKEN, headSha }, { id });
    } catch (e) {
      if (/already exists|duplicate/i.test((e as Error).message)) return true;
      throw e;
    }
    return true;
  }

  // ── Exceptions ───────────────────────────────────────────────────────

  @callable()
  async addException(input: { ruleId: string; paths: string; owner: string; reason: string; days: number }, via?: string) {
    const actor = via ? `${this.actor()} (${via})` : this.actor();
    this.ruleRow(input.ruleId);
    if (!input.owner?.trim() || (input.reason?.trim().length ?? 0) < 10) throw new Error("An exception needs an owner and a reason of at least 10 characters.");
    const days = Math.round(input.days);
    if (!(days >= 1 && days <= 90)) throw new Error("Exceptions last 1 to 90 days. Renew one if you need longer.");
    const spec = JSON.parse(this.ruleRow(input.ruleId).spec) as RuleSpec;
    const prWide = spec.kind === "require_companion" || (spec.kind === "limit" && spec.metric !== "added_lines_per_file");
    const paths = input.paths.trim() || "**";
    if (prWide && !exceptionGlobs(paths).includes("**")) {
      throw new Error(`${input.ruleId} judges the whole PR, not single files, so its exception has to cover every path (**).`);
    }
    const id = `X${(this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM exceptions`[0]?.n ?? 0) + 1}`;
    const now = Date.now();
    const expiresAt = now + days * DAY;
    this.sql`INSERT INTO exceptions (id, rule_id, paths, owner, reason, expires_at, created_at)
      VALUES (${id}, ${input.ruleId}, ${paths}, ${input.owner.trim()}, ${input.reason.trim()}, ${expiresAt}, ${now})`;
    await this.schedule(new Date(expiresAt), "expireException", { id });
    this.log(actor, `granted exception ${id}`, `${input.ruleId} on ${paths} for ${days} days: ${input.reason}`);
    this.refresh();
    return id;
  }

  @callable()
  async revokeException(id: string) {
    this.sql`UPDATE exceptions SET revoked_at = ${Date.now()} WHERE id = ${id} AND revoked_at IS NULL`;
    this.log(this.actor(), `revoked exception ${id}`, "");
    this.refresh();
  }

  async expireException(payload: { id: string }, _s?: Schedule<{ id: string }>) {
    const ex = this.sql<{ rule_id: string; paths: string; revoked_at: number | null }>`SELECT rule_id, paths, revoked_at FROM exceptions WHERE id = ${payload.id}`[0];
    if (!ex || ex.revoked_at) return;
    this.sql`UPDATE exceptions SET expired_at = ${Date.now()} WHERE id = ${payload.id}`;
    this.log("codex-guard", `exception ${payload.id} expired`, `${ex.rule_id} applies to ${ex.paths} again`);
    this.broadcast(JSON.stringify({ type: "toast", message: `Exception ${payload.id} expired: ${ex.rule_id} applies to ${ex.paths} again.` }));
    this.refresh();
  }

  // ── Called by the workflows (RPC) ────────────────────────────────────

  async getEvaluationContext(opts: { ruleIds?: string[]; stages?: RuleStage[] }) {
    const rows = this.sql<RuleRow>`SELECT * FROM rules`;
    const rules: Rule[] = rows
      .filter((r) => (opts.ruleIds ? opts.ruleIds.includes(r.id) : opts.stages?.includes(r.stage)))
      .map((r) => this.toRule(r));
    const exceptions: Exception[] = this.sql<{ id: string; rule_id: string; paths: string; owner: string; reason: string; expires_at: number; revoked_at: number | null }>`
      SELECT * FROM exceptions`.map((e) => ({ id: e.id, ruleId: e.rule_id, paths: e.paths, owner: e.owner, reason: e.reason, expiresAt: e.expires_at, revokedAt: e.revoked_at }));
    return { rules, exceptions, versions: Object.fromEntries(rows.map((r) => [r.id, r.version])) };
  }

  async getCachedPr(n: number): Promise<string | null> {
    return this.sql<{ body: string }>`SELECT body FROM pr_cache WHERE number = ${n}`[0]?.body ?? null;
  }

  async putCachedPr(n: number, body: string) {
    if (new TextEncoder().encode(body).length > 1_500_000) return; // stay well under the 2 MB SQLite row limit
    this.sql`INSERT OR REPLACE INTO pr_cache (number, body, cached_at) VALUES (${n}, ${body}, ${Date.now()})`;
  }

  async replayPlanned(runId: string, total: number) {
    this.sql`UPDATE replay_runs SET prs_total = ${total} WHERE id = ${runId}`;
    this.refresh();
  }

  async recordReplayPr(runId: string, pr: { number: number; title: string }, results: Array<{ ruleId: string; version: number; findings: Finding[] }>) {
    // Workflow steps can retry: a PR already recorded for this run is not recorded twice.
    if (this.sql`SELECT 1 FROM replay_prs WHERE run_id = ${runId} AND pr_number = ${pr.number}`.length) return;
    this.sql`INSERT INTO replay_prs (run_id, pr_number) VALUES (${runId}, ${pr.number})`;
    const run = this.sql<{ rule_ids: string; versions: string }>`SELECT rule_ids, versions FROM replay_runs WHERE id = ${runId}`[0];
    const ids = JSON.parse(run?.rule_ids ?? "[]") as string[];
    const versions = JSON.parse(run?.versions ?? "[]") as number[];
    const planned = new Map(ids.map((id, i) => [id, versions[i]]));
    const now = Date.now();
    for (const r of results) {
      // A rule edited mid-run is a new version: this run's results don't describe it.
      if (planned.get(r.ruleId) !== r.version) continue;
      this.sql`INSERT OR REPLACE INTO replay_scans (run_id, rule_id, rule_version, pr_number, flagged)
        VALUES (${runId}, ${r.ruleId}, ${r.version}, ${pr.number}, ${r.findings.length > 0 ? 1 : 0})`;
      for (const f of r.findings.slice(0, 20)) {
        // Same finding seen in an earlier replay of this version and already labelled: keep the label, don't count it twice.
        const seen = this.sql`SELECT 1 FROM hits WHERE rule_id = ${r.ruleId} AND rule_version = ${r.version} AND source = 'replay'
          AND pr_number = ${pr.number} AND path = ${f.path} AND COALESCE(line, -1) = ${f.line ?? -1} AND evidence = ${f.evidence.slice(0, 500)} LIMIT 1`;
        if (seen.length) continue;
        this.sql`INSERT INTO hits (rule_id, rule_version, source, stage_at_time, run_id, pr_number, pr_title, path, line, evidence, message, created_at)
          VALUES (${r.ruleId}, ${r.version}, 'replay', 'replay', ${runId}, ${pr.number}, ${pr.title}, ${f.path}, ${f.line ?? null}, ${f.evidence.slice(0, 500)}, ${f.message.slice(0, 300)}, ${now})`;
      }
    }
    this.sql`UPDATE replay_runs SET prs_done = prs_done + 1 WHERE id = ${runId}`;
    this.refresh();
  }

  async finishReplay(runId: string, error?: string) {
    this.sql`UPDATE replay_runs SET status = ${error ? "error" : "done"}, error = ${error ?? null}, finished_at = ${Date.now()} WHERE id = ${runId}`;
    this.log("codex-guard", error ? "replay failed" : "replay finished", error ?? runId.slice(0, 8));
    this.refresh();
  }

  async recordCheck(
    pr: { number: number; title: string; url: string; headSha: string; author: string },
    outcome: { standing: Finding[]; waived: Array<Finding & { exceptionId: string }>; stages: Record<string, RuleStage>; versions: Record<string, number>; blocking: number },
    posted: boolean,
    instanceId: string
  ) {
    // Workflow steps can retry: one workflow run records one check.
    const done = this.sql<{ verdict: string }>`SELECT verdict FROM checks WHERE instance_id = ${instanceId}`[0];
    if (done) return done.verdict;
    const now = Date.now();
    const enforced = outcome.standing.filter((f) => outcome.stages[f.ruleId] === "enforced");
    const shadow = outcome.standing.filter((f) => outcome.stages[f.ruleId] === "shadow");
    const rows: Array<[Finding, string | null]> = [...outcome.standing.map((f) => [f, null] as [Finding, null]), ...outcome.waived.map((f) => [f, f.exceptionId] as [Finding, string])];
    for (const [f, waivedBy] of rows) {
      this.sql`INSERT INTO hits (rule_id, rule_version, source, stage_at_time, pr_number, pr_title, path, line, evidence, message, waived_by, created_at)
        VALUES (${f.ruleId}, ${outcome.versions[f.ruleId] ?? 1}, 'check', ${outcome.stages[f.ruleId] ?? "shadow"}, ${pr.number}, ${pr.title},
        ${f.path}, ${f.line ?? null}, ${f.evidence.slice(0, 500)}, ${f.message.slice(0, 300)}, ${waivedBy}, ${now})`;
    }
    // Only error-severity enforced findings fail the commit status; warnings comment but pass.
    const verdict = outcome.blocking > 0 ? "blocked" : enforced.length ? "warned" : "passed";
    this.sql`INSERT INTO checks (pr_number, pr_title, url, sha, author, verdict, enforced, shadow, waived, posted, created_at, instance_id)
      VALUES (${pr.number}, ${pr.title}, ${pr.url}, ${pr.headSha}, ${pr.author}, ${verdict}, ${enforced.length}, ${shadow.length}, ${outcome.waived.length}, ${posted ? 1 : 0}, ${now}, ${instanceId})`;
    this.refresh();
    return verdict;
  }

  // ── Trust maintenance ────────────────────────────────────────────────

  private checkDemotion(ruleId: string) {
    const rule = this.ruleRow(ruleId);
    if (rule.stage !== "enforced") return;
    const track = this.trackRecord(rule);
    const d = shouldDemote(track, this.policy());
    if (d.demote) {
      this.sql`UPDATE rules SET stage = 'shadow', updated_at = ${Date.now()} WHERE id = ${ruleId}`;
      this.log("codex-guard", `auto-demoted ${ruleId} enforced → shadow`, d.reason);
      this.broadcast(JSON.stringify({ type: "toast", message: `${ruleId} moved back to shadow: ${d.reason}` }));
    }
  }

  private trackRecord(rule: RuleRow) {
    // One row per PR: however many findings a PR produced, it counts once.
    const recent = this.sql<{ noise: number; waived: number }>`
      SELECT MAX(label = 'noise') AS noise, MAX(waived_by IS NOT NULL) AS waived FROM hits
      WHERE rule_id = ${rule.id} AND rule_version = ${rule.version} AND source = 'check' AND stage_at_time = 'enforced'
        AND created_at >= ${rule.enforced_at ?? 0}
      GROUP BY pr_number ORDER BY MAX(id) DESC LIMIT 20`;
    return {
      findings: recent.length,
      noise: recent.filter((h) => h.noise === 1).length,
      waived: recent.filter((h) => h.waived === 1).length
    };
  }

  private evidence(rule: RuleRow) {
    const run = this.sql<{ id: string }>`SELECT id FROM replay_runs WHERE status = 'done'
      AND EXISTS (SELECT 1 FROM replay_scans s WHERE s.run_id = replay_runs.id AND s.rule_id = ${rule.id} AND s.rule_version = ${rule.version})
      ORDER BY finished_at DESC LIMIT 1`[0];
    const scans = run
      ? this.sql<{ n: number; flagged: number }>`SELECT COUNT(*) AS n, COALESCE(SUM(flagged), 0) AS flagged FROM replay_scans
          WHERE run_id = ${run.id} AND rule_id = ${rule.id} AND rule_version = ${rule.version}`[0]
      : { n: 0, flagged: 0 };
    const labels = this.sql<{ label: string; n: number }>`SELECT label, COUNT(*) AS n FROM hits
      WHERE rule_id = ${rule.id} AND rule_version = ${rule.version} AND label IS NOT NULL GROUP BY label`;
    const unlabeled = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM hits WHERE rule_id = ${rule.id} AND rule_version = ${rule.version} AND label IS NULL AND waived_by IS NULL`[0]?.n ?? 0;
    return {
      replayDone: !!run,
      prsReplayed: scans.n,
      prsFlagged: scans.flagged,
      real: labels.find((l) => l.label === "real")?.n ?? 0,
      noise: labels.find((l) => l.label === "noise")?.n ?? 0,
      unlabeled
    };
  }

  // ── Chat ─────────────────────────────────────────────────────────────

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const workersai = createWorkersAI({ binding: withDedupedStream(this.env.AI) });
    const repo = this.setting("repo") ?? "(no repo connected yet)";
    const rules = this.state.rules
      .map((r) => `${r.id} [${r.stage}] ${r.title}: ${r.describe}. Precision ${r.precision === null ? "unknown" : Math.round(r.precision * 100) + "%"}, ${r.evidence.real} real / ${r.evidence.noise} noise, flagged ${r.evidence.prsFlagged}/${r.evidence.prsReplayed} replayed PRs. Next: ${r.gate.reason}`)
      .join("\n");

    const result = streamText({
      model: workersai((this.env.CHAT_MODEL || DEFAULT_MODEL) as Parameters<typeof workersai>[0]),
      system: `You are Codex Guard for the repository ${repo}. You help engineers understand and govern the automated checks that enforce their written engineering standards.

How it works: every rule cites a sentence of the standards. A rule is replayed over recently merged PRs, earns measured precision from findings people label real or noise, runs silently in shadow, and only blocks PRs once enforced. Enforced rules that the team keeps calling noise are moved back to shadow automatically. Exceptions waive one rule for a path pattern, with an owner, a reason and an expiry.

Current rules:
${rules || "(none yet: suggest importing the standards)"}

Policy: enforce at precision >= ${Math.round(this.policy().minPrecision * 100)}% over >= ${this.policy().minLabels} labels.

Be brief and concrete. Quote rule ids. Use tools to look things up instead of guessing. Never claim a rule is accurate without its measured precision. Changes (promote, exception, new rule) go through tools that a person approves.
With no labelled findings or replay results, say there is no data yet and offer a replay; never guess how often a rule would fire.
Always answer in words, not only with tool calls: say what you found, and before proposing a change say in one sentence what it does.
If a tool returns an error, tell the person what it said and what you suggest. Speak to them directly ("you"), not about them. Never retry with a broader change (a wider path, a longer expiry, an override) unless they ask for it.`,
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages),
        toolCalls: "before-last-2-messages"
      }),
      tools: this.chatTools(),
      stopWhen: stepCountIs(8),
      abortSignal: options?.abortSignal
    });
    return result.toUIMessageStreamResponse();
  }

  private chatTools() {
    // Models often send numbers as strings ({"days": "14"}). Accept digit strings, nothing looser.
    const num = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]);
    const ruleId = z.string().describe("Rule id, e.g. R3");
    return {
      explainRule: tool({
        description: "Look up one rule: its citation, logic, evidence, recent findings and what it needs to move to the next stage.",
        inputSchema: z.object({ ruleId }),
        execute: async ({ ruleId }) => {
          const d = await this.getRuleDetail(ruleId);
          return { ...d.rule, spec: d.spec, recentFindings: d.hits.slice(0, 8).map((h) => ({ pr: h.prNumber, path: h.path, line: h.line, evidence: h.evidence, label: h.label, source: h.source })) };
        }
      }),
      explainCheck: tool({
        description: "Explain the latest Codex Guard check of a pull request: what blocked it, what ran in shadow, what was waived.",
        inputSchema: z.object({ prNumber: num.pipe(z.number().int().positive()) }),
        execute: async ({ prNumber }) => {
          const check = this.sql<CheckRow>`SELECT pr_number AS prNumber, pr_title AS prTitle, verdict, enforced, shadow, waived, created_at AS createdAt FROM checks WHERE pr_number = ${prNumber} ORDER BY id DESC LIMIT 1`[0];
          if (!check) return { error: `No check recorded for PR #${prNumber}. Offer to run one.` };
          const findings = this.sql`SELECT rule_id AS ruleId, stage_at_time AS stage, path, line, evidence, message, waived_by AS waivedBy FROM hits WHERE source = 'check' AND pr_number = ${prNumber} AND created_at = ${check.createdAt}`;
          return { check, findings };
        }
      }),
      noisiestRules: tool({
        description: "Rank rules by how often their findings were labelled noise or waived.",
        inputSchema: z.object({}),
        execute: async () =>
          this.state.rules
            .map((r) => ({ id: r.id, title: r.title, stage: r.stage, noise: r.evidence.noise, real: r.evidence.real, precision: r.precision, waived: r.track.waived }))
            .sort((a, b) => b.noise - a.noise || b.waived - a.waived)
            .slice(0, 8)
      }),
      runCheck: tool({
        description: "Run Codex Guard on a pull request now, without posting to GitHub. Results arrive in the PR checks tab within a minute.",
        inputSchema: z.object({ prNumber: num.pipe(z.number().int().positive()) }),
        execute: async ({ prNumber }) => ({ started: await this.checkPullRequest(prNumber) })
      }),
      replayRules: tool({
        description: "Replay rules over recently merged PRs to measure how often they fire. Read-only.",
        inputSchema: z.object({ ruleIds: z.array(z.string()).min(1) }),
        execute: async ({ ruleIds }) => ({ runId: await this.startReplay(ruleIds), prs: this.replayCount() })
      }),
      promoteRule: tool({
        description: "Move a rule to another stage (draft → shadow → enforced, or back to shadow, or retired). The gate decides; an override needs a written reason.",
        inputSchema: z.object({ ruleId, to: RuleStage, overrideReason: z.string().optional() }),
        needsApproval: true,
        execute: async ({ ruleId, to, overrideReason }) => {
          try {
            return await this.promote(ruleId, to, overrideReason, "approved in chat");
          } catch (e) {
            return { ok: false, error: (e as Error).message };
          }
        }
      }),
      grantException: tool({
        description: "Grant an exception: waive one existing rule for a path pattern for a limited time. Needs an owner and a reason. Use exactly the path the person asked for; never widen it.",
        inputSchema: z.object({
          ruleId,
          paths: z.string().describe("Glob, e.g. legacy/**"),
          owner: z.string().describe("GitHub handle or team that owns the exception"),
          reason: z.string(),
          days: num.pipe(z.number().int().min(1).max(90))
        }),
        needsApproval: true,
        execute: async (input) => {
          try {
            return { id: await this.addException(input, "approved in chat") };
          } catch (e) {
            return { ok: false, error: (e as Error).message };
          }
        }
      }),
      draftRule: tool({
        description: "Only when the person explicitly asks for a NEW rule: draft it from one sentence of the standards document, copied exactly as the citation. Never use this for exceptions, waivers or promotions.",
        inputSchema: z.object({
          title: z.string(),
          citation: z.string(),
          severity: z.enum(["error", "warning"]).default("warning"),
          spec: z.record(z.string(), z.unknown()).describe("Rule spec: forbid_pattern | require_companion | limit | llm_check")
        }),
        needsApproval: true,
        execute: async (input) => {
          try {
            return { id: await this.addRule(input) };
          } catch (e) {
            return { ok: false, error: (e as Error).message };
          }
        }
      })
    };
  }

  // ── State the UI renders ─────────────────────────────────────────────

  private refresh() {
    const rows = this.sql<RuleRow>`SELECT * FROM rules ORDER BY CAST(SUBSTR(id, 2) AS INTEGER)`;
    const now = Date.now();
    this.setState({
      repo: this.setting("repo"),
      policy: this.policy(),
      replayCount: this.replayCount(),
      hasToken: !!this.env.GITHUB_TOKEN,
      standards: this.setting("standards"),
      compile: this.state?.compile ?? this.initialState.compile,
      rules: rows.map((r) => this.card(r)),
      exceptions: this.sql<{ id: string; rule_id: string; paths: string; owner: string; reason: string; expires_at: number; created_at: number; revoked_at: number | null }>`
        SELECT * FROM exceptions ORDER BY created_at DESC LIMIT 100`.map((e) => ({
        id: e.id,
        ruleId: e.rule_id,
        paths: e.paths,
        owner: e.owner,
        reason: e.reason,
        expiresAt: e.expires_at,
        createdAt: e.created_at,
        status: e.revoked_at ? "revoked" : e.expires_at <= now ? "expired" : "active"
      })),
      checks: this.sql<CheckRow>`SELECT pr_number AS prNumber, pr_title AS prTitle, url, author, verdict, enforced, shadow, waived, posted, created_at AS createdAt
        FROM checks ORDER BY id DESC LIMIT 50`,
      runs: this.sql<{ id: string; rule_ids: string; status: string; prs_total: number; prs_done: number; error: string | null; started_at: number }>`
        SELECT * FROM replay_runs ORDER BY started_at DESC LIMIT 10`.map((r) => ({
        id: r.id,
        ruleIds: JSON.parse(r.rule_ids) as string[],
        status: r.status,
        total: r.prs_total,
        done: r.prs_done,
        error: r.error,
        startedAt: r.started_at
      })),
      audit: this.sql<AuditRow>`SELECT at, actor, action, detail FROM audit ORDER BY id DESC LIMIT 100`
    });
  }

  private card(r: RuleRow): RuleCard {
    const spec = JSON.parse(r.spec) as RuleSpec;
    const e = this.evidence(r);
    const next = NEXT[r.stage];
    const gate = next ? canPromote(r.stage, next, e, this.policy()) : { allowed: false, reason: "It comments on PRs that break this standard and can fail the check.", overridable: false };
    const running = this.sql<{ prs_total: number; prs_done: number }>`SELECT prs_total, prs_done FROM replay_runs WHERE status = 'running' AND rule_ids LIKE ${`%"${r.id}"%`} LIMIT 1`[0];
    return {
      id: r.id,
      title: r.title,
      citation: r.citation,
      section: r.section,
      severity: r.severity,
      kind: spec.kind,
      describe: describeSpec(spec),
      stage: r.stage,
      version: r.version,
      overrideReason: r.override_reason,
      evidence: e,
      precision: precision(e),
      track: this.trackRecord(r),
      gate: { next, ...gate },
      replay: running ? { done: running.prs_done, total: running.prs_total } : null
    };
  }

  // ── Helpers ──────────────────────────────────────────────────────────

  private toRule(r: RuleRow): Rule {
    return { id: r.id, title: r.title, citation: r.citation, section: r.section, severity: r.severity, stage: r.stage, spec: JSON.parse(r.spec) };
  }

  private ruleRow(id: string): RuleRow {
    const r = this.sql<RuleRow>`SELECT * FROM rules WHERE id = ${id}`[0];
    if (!r) throw new Error(`No rule ${id}.`);
    return r;
  }

  private llm() {
    return workersAi(this.env.AI, this.env.RULE_MODEL || DEFAULT_MODEL);
  }

  private setting(key: string): string | null {
    return this.sql<{ value: string }>`SELECT value FROM settings WHERE key = ${key}`[0]?.value ?? null;
  }

  private setSetting(key: string, value: string) {
    this.sql`INSERT OR REPLACE INTO settings (key, value) VALUES (${key}, ${value})`;
  }

  private policy(): Policy {
    const raw = this.setting("policy");
    return raw ? { ...DEFAULT_POLICY, ...JSON.parse(raw) } : DEFAULT_POLICY;
  }

  private replayCount() {
    return Number(this.setting("replayCount") ?? 30);
  }

  private requireRepo() {
    const repo = this.setting("repo");
    if (!repo) throw new Error("Connect a repository first.");
    return repo;
  }

  private setCompile(compile: AgentState["compile"]) {
    this.setState({ ...this.state, compile });
  }

  private log(actor: string, action: string, detail: string) {
    this.sql`INSERT INTO audit (at, actor, action, detail) VALUES (${Date.now()}, ${actor}, ${action}, ${detail})`;
  }
}
