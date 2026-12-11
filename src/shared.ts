import type { Policy } from "./engine/lifecycle";
import type { RuleSpec, RuleStage } from "./engine/rules";

/** Shapes shared by the agent (server) and the UI (client). */

export interface RuleCard {
  id: string;
  title: string;
  citation: string;
  section: string;
  severity: "error" | "warning";
  kind: RuleSpec["kind"];
  describe: string;
  stage: RuleStage;
  version: number;
  overrideReason: string | null;
  evidence: { replayDone: boolean; prsReplayed: number; prsFlagged: number; real: number; noise: number; unlabeled: number };
  precision: number | null;
  track: { findings: number; noise: number; waived: number };
  gate: { next: RuleStage | null; allowed: boolean; reason: string; overridable: boolean };
  replay: { done: number; total: number } | null;
}

export interface HitRow {
  id: number;
  source: "replay" | "check";
  stageAtTime: string;
  prNumber: number;
  prTitle: string | null;
  path: string;
  line: number | null;
  evidence: string;
  message: string;
  label: "real" | "noise" | null;
  waivedBy: string | null;
  createdAt: number;
}

export interface CheckRow {
  prNumber: number;
  prTitle: string | null;
  url?: string | null;
  author?: string | null;
  verdict: "blocked" | "warned" | "passed";
  enforced: number;
  shadow: number;
  waived: number;
  posted?: number;
  createdAt: number;
}

export interface AuditRow {
  at: number;
  actor: string;
  action: string;
  detail: string;
}

export interface ExceptionRow {
  id: string;
  ruleId: string;
  paths: string;
  owner: string;
  reason: string;
  expiresAt: number;
  createdAt: number;
  status: "active" | "expired" | "revoked";
}

export interface RunRow {
  id: string;
  ruleIds: string[];
  status: string;
  total: number;
  done: number;
  error: string | null;
  startedAt: number;
}

export interface AgentState {
  repo: string | null;
  policy: Policy;
  replayCount: number;
  hasToken: boolean;
  standards: string | null;
  compile: { status: "idle" | "running" | "done" | "error"; message: string; rejected: Array<{ title: string; section: string; reason: string }> };
  rules: RuleCard[];
  exceptions: ExceptionRow[];
  checks: CheckRow[];
  runs: RunRow[];
  audit: AuditRow[];
}

export interface RuleDetail {
  rule: RuleCard;
  spec: RuleSpec;
  hits: HitRow[];
  repo: string | null;
}

/** Durable Object names can't hold "/", so a repo maps to owner--name. */
export const agentNameFor = (repo: string) => repo.toLowerCase().replace("/", "--");
