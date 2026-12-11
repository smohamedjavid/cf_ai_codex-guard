import type { RuleStage } from "./rules";

/**
 * The trust model. A rule earns the right to block a PR with measured
 * precision, and loses it again when the team keeps calling it noise.
 */

export type Label = "real" | "noise";

export interface Evidence {
  /** Replay finished at least once for the current version of the rule. */
  replayDone: boolean;
  prsReplayed: number;
  /** PRs in the replay where the rule fired at least once. */
  prsFlagged: number;
  real: number;
  noise: number;
}

export interface Policy {
  /** Precision needed to enforce. */
  minPrecision: number;
  /** Labels needed before precision means anything. */
  minLabels: number;
  /** Share of enforced findings labelled noise or waived that triggers a demotion. */
  demoteNoiseRate: number;
  /** Findings needed before a demotion can trigger. */
  demoteMinSample: number;
}

export const DEFAULT_POLICY: Policy = {
  minPrecision: 0.8,
  minLabels: 5,
  demoteNoiseRate: 0.3,
  demoteMinSample: 5
};

export function precision(e: Pick<Evidence, "real" | "noise">): number | null {
  const n = e.real + e.noise;
  return n === 0 ? null : e.real / n;
}

export interface GateResult {
  allowed: boolean;
  /** Plain-language reason, shown in the UI and to the chat agent. */
  reason: string;
  /** True when a person may still promote by giving a written override reason. */
  overridable: boolean;
}

export function canPromote(from: RuleStage, to: RuleStage, e: Evidence, p: Policy = DEFAULT_POLICY): GateResult {
  if (from === "retired" && to === "draft") {
    return { allowed: true, reason: "Back to draft for another round.", overridable: false };
  }
  if (from === "draft" && to === "shadow") {
    return e.replayDone
      ? { allowed: true, reason: `Replayed over ${e.prsReplayed} merged PRs.`, overridable: false }
      : { allowed: false, reason: "Replay it against history first.", overridable: false };
  }
  if (from === "shadow" && to === "enforced") {
    const labels = e.real + e.noise;
    const prec = precision(e);
    if (labels === 0 && e.prsFlagged === 0) {
      return {
        allowed: false,
        reason: `It never fired across ${e.prsReplayed} merged PRs, so its precision is unknown. Keep it in shadow until it has a track record.`,
        overridable: true
      };
    }
    if (labels < p.minLabels) {
      return {
        allowed: false,
        reason: `${labels} of the ${p.minLabels} labels it needs. Label more findings before enforcing.`,
        overridable: true
      };
    }
    if (prec !== null && prec < p.minPrecision) {
      return {
        allowed: false,
        reason: `Precision ${pct(prec)} is under the ${pct(p.minPrecision)} bar (${e.real} real, ${e.noise} noise).`,
        overridable: true
      };
    }
    return {
      allowed: true,
      reason: `Precision ${pct(prec ?? 1)} over ${labels} labelled findings.`,
      overridable: false
    };
  }
  if (to === "retired" || (from === "enforced" && to === "shadow")) {
    return { allowed: true, reason: "Stepping down is always allowed.", overridable: false };
  }
  return { allowed: false, reason: from === "draft" ? "A draft goes to shadow first." : `A ${from} rule can't move to ${to}.`, overridable: false };
}

/**
 * An enforced rule's recent record, counted in PRs, not findings: a PR author decides how many findings
 * their PR produces, so one PR can't outvote the rest. Only people move the needle: noise is a PR where
 * someone labelled a finding noise. Waivers are shown but never counted, because their volume is set by
 * whoever writes the PR.
 */
export interface EnforcedTrackRecord {
  /** Distinct PRs with an enforced finding since the rule was last promoted (most recent 20). */
  findings: number;
  /** Of those, PRs where a person labelled a finding noise. */
  noise: number;
  /** Of those, PRs where an exception waived a finding. Informational only. */
  waived: number;
}

/** Should an enforced rule be stepped back to shadow? */
export function shouldDemote(t: EnforcedTrackRecord, p: Policy = DEFAULT_POLICY): { demote: boolean; reason: string } {
  if (t.findings < p.demoteMinSample) return { demote: false, reason: "Not enough enforced PRs yet." };
  const rate = t.noise / t.findings;
  if (rate >= p.demoteNoiseRate) {
    return {
      demote: true,
      reason: `People labelled it noise on ${t.noise} of its last ${t.findings} PRs (${pct(rate)}), above the ${pct(p.demoteNoiseRate)} limit. Moved back to shadow so it stops blocking PRs while it is fixed.`
    };
  }
  return { demote: false, reason: `Labelled noise on ${pct(rate)} of recent PRs.` };
}

export function pct(x: number): string {
  return `${Math.round(x * 100)} %`;
}
