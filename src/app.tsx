import { useCallback, useEffect, useState } from "react";
import { useAgent } from "agents/react";
import type { RepoGuard } from "./agent";
import type { RuleStage } from "./engine/rules";
import { agentNameFor, type AgentState, type HitRow, type RuleCard, type RuleDetail } from "./shared";
import { Chat } from "./ui/Chat";
import exampleCodex from "../examples/engineering-codex.md?raw";

const STAGES: Array<{ id: RuleStage; name: string; meaning: string }> = [
  { id: "draft", name: "Draft", meaning: "Compiled from the standards. Not yet tested." },
  { id: "shadow", name: "Shadow", meaning: "Runs on every PR, silently. Building a record." },
  { id: "enforced", name: "Enforced", meaning: "Comments on PRs and can fail the check." },
  { id: "retired", name: "Retired", meaning: "Off." }
];

const STAGE_COLOR: Record<RuleStage, string> = {
  draft: "bg-draft",
  shadow: "bg-shadow",
  enforced: "bg-enforced",
  retired: "bg-retired"
};

const KIND_LABEL: Record<RuleCard["kind"], string> = {
  forbid_pattern: "pattern",
  require_companion: "companion",
  limit: "limit",
  llm_check: "LLM judge"
};

type Tab = "rules" | "checks" | "exceptions" | "standards" | "audit";

export default function App() {
  const [repo, setRepo] = useState<string | null>(() => new URLSearchParams(location.search).get("repo"));
  if (!repo) return <RepoPicker onPick={(r) => (history.replaceState(null, "", `?repo=${r}`), setRepo(r))} />;
  return <Guard key={repo} repo={repo} />;
}

function RepoPicker({ onPick }: { onPick: (repo: string) => void }) {
  const [value, setValue] = useState("cloudflare/workers-sdk");
  const valid = /^[\w.-]+\/[\w.-]+$/.test(value);
  return (
    <main className="mx-auto flex min-h-full max-w-xl flex-col justify-center px-6 py-16">
      <Wordmark />
      <h1 className="mt-10 text-4xl font-semibold leading-tight tracking-tight">
        Engineering standards that prove they're right before they block a PR.
      </h1>
      <p className="mt-4 text-[15px] leading-relaxed text-muted">
        Codex Guard reads your written standards and turns each one into a check. Every check is replayed against your merged PRs, earns a measured precision from the
        findings you label, and runs silently until it clears the bar. If the team starts calling it noise, it steps back on its own.
      </p>
      <form
        className="mt-10"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onPick(value.trim());
        }}
      >
        <label htmlFor="repo" className="text-sm font-semibold">
          GitHub repository
        </label>
        <div className="mt-2 flex gap-2">
          <input
            id="repo"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className="flex-1 rounded-md border border-line bg-card px-3 py-2.5 font-mono text-sm outline-none focus:border-ink"
            spellCheck={false}
          />
          <button disabled={!valid} className="rounded-md bg-ink px-5 text-sm font-semibold text-white disabled:opacity-40">
            Open
          </button>
        </div>
        <p className="mt-2 text-xs text-muted">Any public repo works for replays. Posting to PRs needs a token and a webhook (see the README).</p>
      </form>
    </main>
  );
}

function Wordmark() {
  return (
    <div className="flex items-center gap-2">
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden>
        <rect x="1" y="1" width="20" height="20" rx="5" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="M6 11.5l3.2 3.2L16 7.8" fill="none" stroke="var(--color-enforced)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="text-[15px] font-semibold tracking-tight">Codex Guard</span>
    </div>
  );
}

function Guard({ repo }: { repo: string }) {
  const [state, setState] = useState<AgentState | undefined>();
  const [tab, setTab] = useState<Tab>("rules");
  const [openRule, setOpenRule] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);
  const [chatOpen, setChatOpen] = useState(true);

  const agent = useAgent<RepoGuard, AgentState>({
    agent: "RepoGuard",
    name: agentNameFor(repo),
    onStateUpdate: useCallback((s: AgentState) => setState(s), []),
    onMessage: useCallback((m: MessageEvent) => {
      try {
        const data = JSON.parse(String(m.data));
        if (data?.type === "toast") setToast({ text: data.message });
      } catch {
        /* chat frames are not ours */
      }
    }, [])
  });

  useEffect(() => {
    if (state && !state.repo) agent.stub.connectRepo(repo).catch((e: Error) => setToast({ text: e.message, bad: true }));
  }, [state?.repo, state === undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  const act = useCallback(async <T,>(fn: () => Promise<T>, ok?: string) => {
    try {
      const r = await fn();
      if (ok) setToast({ text: ok });
      return r;
    } catch (e) {
      setToast({ text: (e as Error).message.replace(/^Error: /, ""), bad: true });
      return undefined;
    }
  }, []);

  if (!state) return <div className="p-10 text-sm text-muted">Connecting to the guard for {repo}…</div>;

  const needsStandards = state.rules.length === 0;

  return (
    <div className="flex h-full">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-5 whitespace-nowrap border-b border-line bg-card px-6 py-3">
          <Wordmark />
          <a href={`https://github.com/${repo}`} target="_blank" rel="noreferrer" className="font-mono text-sm text-muted hover:text-ink">
            {repo}
          </a>
          <nav className="ml-4 flex gap-1" aria-label="Sections">
            {(["rules", "checks", "exceptions", "standards", "audit"] as Tab[]).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`rounded-md px-3 py-1.5 text-sm ${tab === t ? "bg-paper font-semibold" : "text-muted hover:text-ink"}`}
                aria-current={tab === t}
              >
                {{ rules: "Rules", checks: "PR checks", exceptions: "Exceptions", standards: "Standards", audit: "Audit log" }[t]}
                {t === "exceptions" && state.exceptions.filter((e) => e.status === "active").length > 0 && (
                  <span className="ml-1.5 text-xs text-muted">{state.exceptions.filter((e) => e.status === "active").length}</span>
                )}
              </button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-4 text-xs text-muted">
            <span className="hidden 2xl:inline" title="The bar a rule must clear before it can block a PR">
              Enforce at ≥{Math.round(state.policy.minPrecision * 100)} % precision, ≥{state.policy.minLabels} labels
            </span>
            <span className={`hidden xl:inline ${state.hasToken ? "text-ok" : ""}`}>{state.hasToken ? "GitHub token set" : "Read-only (no token)"}</span>
            <button onClick={() => setChatOpen((o) => !o)} className="rounded-md border border-line px-2.5 py-1 font-medium text-ink">
              {chatOpen ? "Hide chat" : "Chat"}
            </button>
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-auto">
          {needsStandards && tab === "rules" ? (
            <StandardsImport state={state} act={act} agent={agent} />
          ) : tab === "rules" ? (
            <Board state={state} onOpen={setOpenRule} act={act} agent={agent} />
          ) : tab === "checks" ? (
            <Checks state={state} act={act} agent={agent} />
          ) : tab === "exceptions" ? (
            <Exceptions state={state} act={act} agent={agent} />
          ) : tab === "standards" ? (
            <StandardsImport state={state} act={act} agent={agent} />
          ) : (
            <Audit state={state} />
          )}
        </main>
      </div>

      {chatOpen && (
        <div className="hidden h-full lg:block">
          <Chat agent={agent} />
        </div>
      )}

      {openRule && <RuleDrawer ruleId={openRule} state={state} agent={agent} act={act} onClose={() => setOpenRule(null)} />}

      {toast && (
        <div role="status" className={`fixed bottom-5 left-1/2 z-50 max-w-xl -translate-x-1/2 rounded-md px-4 py-3 text-sm text-white shadow-lg ${toast.bad ? "bg-noise" : "bg-ink"}`}>
          {toast.text}
        </div>
      )}
    </div>
  );
}

type Agent = ReturnType<typeof useAgent<RepoGuard, AgentState>>;
type Act = <T>(fn: () => Promise<T>, ok?: string) => Promise<T | undefined>;

// ── Standards ──────────────────────────────────────────────────────────

function StandardsImport({ state, act, agent }: { state: AgentState; act: Act; agent: Agent }) {
  const [text, setText] = useState(state.standards ?? "");
  const running = state.compile.status === "running";
  return (
    <section className="mx-auto max-w-3xl px-6 py-10">
      <h2 className="text-2xl font-semibold tracking-tight">{state.rules.length ? "Standards" : "Start with your written standards"}</h2>
      <p className="mt-2 text-[15px] text-muted">
        Paste the document your team already follows. Llama 3.3 on Workers AI drafts a rule for each checkable sentence. A rule whose quoted source isn't in the
        document is thrown out, so nothing here is invented.
      </p>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={16}
        className="mt-6 w-full rounded-md border border-line bg-card p-4 font-mono text-[13px] leading-relaxed outline-none focus:border-ink"
        placeholder="# Engineering standards…"
        aria-label="Standards document"
      />
      <div className="mt-3 flex items-center gap-3">
        <button
          disabled={running || text.trim().length < 20}
          onClick={() => act(() => agent.stub.importStandards(text))}
          className="rounded-md bg-ink px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
        >
          {running ? "Drafting rules…" : state.rules.length ? "Draft rules from changes" : "Draft rules"}
        </button>
        {!text && (
          <button onClick={() => setText(exampleCodex)} className="rounded-md border border-line px-4 py-2 text-sm font-semibold">
            Use the example codex
          </button>
        )}
        {state.compile.message && <span className={`text-sm ${state.compile.status === "error" ? "text-noise" : "text-muted"}`}>{state.compile.message}</span>}
      </div>
      {state.compile.rejected.length > 0 && (
        <div className="mt-8">
          <h3 className="text-sm font-semibold">Proposals the guard refused</h3>
          <ul className="mt-2 divide-y divide-line rounded-md border border-line bg-card">
            {state.compile.rejected.map((r, i) => (
              <li key={i} className="px-4 py-2.5 text-sm">
                <span className="font-medium">{r.title}</span> <span className="text-muted">({r.section})</span>
                <p className="text-muted">{r.reason}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

// ── Board ──────────────────────────────────────────────────────────────

function Board({ state, onOpen, act, agent }: { state: AgentState; onOpen: (id: string) => void; act: Act; agent: Agent }) {
  const drafts = state.rules.filter((r) => r.stage === "draft" && !r.replay && !r.evidence.replayDone);
  const running = state.runs.find((r) => r.status === "running");
  return (
    <section className="px-6 py-6">
      <div className="mb-5 flex items-center gap-3">
        <p className="text-sm text-muted">
          {state.rules.length} rules from your standards. Replays read the last {state.replayCount} merged PRs of {state.repo}.
        </p>
        {running ? (
          <span className="ml-auto text-sm text-shadow">
            Replaying {running.ruleIds.join(", ")}: {running.done}/{running.total || "…"} PRs
          </span>
        ) : (
          drafts.length > 0 && (
            <button
              onClick={() => act(() => agent.stub.startReplay(drafts.map((d) => d.id)), `Replaying ${drafts.length} drafts over ${state.replayCount} merged PRs.`)}
              className="ml-auto rounded-md bg-ink px-4 py-2 text-sm font-semibold text-white"
            >
              Replay {drafts.length} draft{drafts.length === 1 ? "" : "s"} against history
            </button>
          )
        )}
      </div>
      {state.runs[0]?.status === "error" && <p className="mb-4 rounded-md bg-noise/10 px-4 py-2 text-sm text-noise">Last replay failed: {state.runs[0].error}</p>}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        {STAGES.map((s) => {
          const rules = state.rules.filter((r) => r.stage === s.id);
          return (
            <div key={s.id} className="min-w-0">
              <div className="mb-3 border-b border-line pb-2">
                <div className="flex items-center gap-2">
                  <span className={`h-2.5 w-2.5 rounded-full ${STAGE_COLOR[s.id]}`} />
                  <h3 className="text-sm font-semibold">{s.name}</h3>
                  <span className="text-sm text-faint">{rules.length}</span>
                </div>
                <p className="mt-1 text-xs text-muted">{s.meaning}</p>
              </div>
              <div className="space-y-3">
                {rules.map((r) => (
                  <RuleTile key={r.id} rule={r} onOpen={() => onOpen(r.id)} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function RuleTile({ rule, onOpen }: { rule: RuleCard; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className={`block w-full rounded-lg border bg-card p-3.5 text-left transition-colors hover:border-ink ${rule.stage === "enforced" ? "border-enforced/40" : "border-line"}`}>
      <div className="flex items-center gap-2 text-xs text-muted">
        <span className="font-mono font-medium text-ink">{rule.id}</span>
        <span>{KIND_LABEL[rule.kind]}</span>
        <span className={`ml-auto ${rule.severity === "error" ? "text-noise" : ""}`}>{rule.severity}</span>
      </div>
      <p className="mt-1.5 text-sm font-semibold leading-snug">{rule.title}</p>
      <p className="mt-1 line-clamp-2 text-xs italic leading-relaxed text-muted">“<Prose text={rule.citation} />”</p>
      <Ledger rule={rule} />
      {rule.replay ? (
        <p className="mt-2 text-xs text-shadow">
          Replaying… {rule.replay.done}/{rule.replay.total || "?"}
        </p>
      ) : rule.stage === "enforced" ? (
        <p className="mt-2 text-xs text-enforced">{rule.overrideReason ? "Enforced by override" : "Blocking PRs"}</p>
      ) : rule.gate.next ? (
        <p className={`mt-2 text-xs ${rule.gate.allowed ? "text-ok" : "text-muted"}`}>{rule.gate.allowed ? `Ready for ${rule.gate.next}` : rule.gate.reason}</p>
      ) : null}
    </button>
  );
}

/** The evidence ledger: one mark per labelled finding. Ink is real, red is noise, hollow is waiting for a label. */
function Ledger({ rule }: { rule: RuleCard }) {
  const { real, noise, unlabeled, prsFlagged, prsReplayed } = rule.evidence;
  if (!rule.evidence.replayDone && real + noise + unlabeled === 0) return null;
  const marks = [...Array(real).fill("real"), ...Array(noise).fill("noise"), ...Array(Math.min(unlabeled, 30)).fill("open")].slice(0, 30);
  return (
    <div className="mt-3">
      <div className="flex flex-wrap gap-[3px]" aria-label={`${real} real, ${noise} noise, ${unlabeled} unlabelled`}>
        {marks.map((m, i) => (
          <span key={i} className={`h-3 w-[5px] rounded-[1px] ${m === "real" ? "bg-real" : m === "noise" ? "bg-noise" : "border border-faint"}`} />
        ))}
      </div>
      <p className="mt-1.5 text-[11px] text-muted">
        {rule.precision === null ? "precision unknown" : `${Math.round(rule.precision * 100)} % precision`} ·{" "}
        {rule.evidence.replayDone ? `fired on ${prsFlagged}/${prsReplayed} merged PRs` : "from a replay that did not finish"}
      </p>
    </div>
  );
}

// ── Rule drawer ────────────────────────────────────────────────────────

function RuleDrawer({ ruleId, state, agent, act, onClose }: { ruleId: string; state: AgentState; agent: Agent; act: Act; onClose: () => void }) {
  const [detail, setDetail] = useState<RuleDetail | null>(null);
  const [override, setOverride] = useState("");
  const card = state.rules.find((r) => r.id === ruleId);
  const fingerprint = card ? JSON.stringify([card.evidence, card.stage, card.version, card.track]) : "";

  useEffect(() => {
    agent.stub.getRuleDetail(ruleId).then(setDetail).catch(() => setDetail(null));
  }, [ruleId, fingerprint]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!card) return null;
  const byPr = groupBy(detail?.hits ?? [], (h) => h.prNumber);

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-ink/20" onClick={onClose}>
      <aside role="dialog" aria-label={`Rule ${card.id}`} className="h-full w-[680px] overflow-y-auto bg-card shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="sticky top-0 z-10 flex items-center gap-3 border-b border-line bg-card px-6 py-4">
          <span className={`h-2.5 w-2.5 rounded-full ${STAGE_COLOR[card.stage]}`} />
          <span className="font-mono text-sm">{card.id}</span>
          <span className="text-sm text-muted">
            {card.stage} · v{card.version}
          </span>
          <button onClick={onClose} className="ml-auto text-sm text-muted hover:text-ink" aria-label="Close">
            Close
          </button>
        </div>

        <div className="space-y-8 px-6 py-6">
          <div>
            <h2 className="text-xl font-semibold leading-snug">{card.title}</h2>
            <blockquote className="mt-3 border-l-2 border-ink pl-4 text-[15px] leading-relaxed">
              <Prose text={card.citation} />
              <footer className="mt-1 text-xs text-muted">Standards, “{card.section}”</footer>
            </blockquote>
          </div>

          <div>
            <h3 className="text-sm font-semibold">What it checks</h3>
            <p className="mt-1 text-sm text-muted">{card.describe}</p>
            {detail && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-muted">Rule spec</summary>
                <pre className="mt-2 overflow-auto rounded-md bg-paper p-3 font-mono text-xs">{JSON.stringify(detail.spec, null, 2)}</pre>
              </details>
            )}
          </div>

          <div className="rounded-lg border border-line p-4">
            <div className="flex items-start gap-4">
              <div className="flex-1">
                <h3 className="text-sm font-semibold">{card.gate.next ? `Next: ${card.gate.next}` : "Enforced"}</h3>
                <p className="mt-1 text-sm text-muted">{card.gate.reason}</p>
                {card.overrideReason && <p className="mt-1 text-xs text-enforced">Promoted by override: {card.overrideReason}</p>}
                {card.stage === "enforced" && (
                  <p className="mt-1 text-xs text-muted">
                    Labelled noise on {card.track.noise} of its last {card.track.findings} enforced PRs ({card.track.waived} waived, which don't count). It steps
                    back to shadow at {Math.round(state.policy.demoteNoiseRate * 100)} %.
                  </p>
                )}
              </div>
              <div className="flex shrink-0 flex-col gap-2">
                {card.stage === "draft" && !card.replay && (
                  <button onClick={() => act(() => agent.stub.startReplay([card.id]), "Replay started.")} className="rounded-md border border-line px-3 py-1.5 text-sm font-semibold">
                    Replay
                  </button>
                )}
                {card.gate.next && card.gate.allowed && (
                  <button onClick={() => act(() => agent.stub.promote(card.id, card.gate.next as RuleStage), `${card.id} is now ${card.gate.next}.`)} className="rounded-md bg-ink px-3 py-1.5 text-sm font-semibold text-white">
                    Move to {card.gate.next}
                  </button>
                )}
                {card.stage === "enforced" && (
                  <button onClick={() => act(() => agent.stub.promote(card.id, "shadow"), `${card.id} is back in shadow.`)} className="rounded-md border border-line px-3 py-1.5 text-sm font-semibold">
                    Back to shadow
                  </button>
                )}
                {card.stage !== "retired" && (
                  <button onClick={() => act(() => agent.stub.promote(card.id, "retired"), `${card.id} retired.`)} className="text-xs text-muted hover:text-noise">
                    Retire
                  </button>
                )}
                {card.stage === "retired" && (
                  <button onClick={() => act(() => agent.stub.promote(card.id, "draft"))} className="rounded-md border border-line px-3 py-1.5 text-sm font-semibold">
                    Revive as draft
                  </button>
                )}
              </div>
            </div>
            {card.gate.next && !card.gate.allowed && card.gate.overridable && (
              <div className="mt-4 flex gap-2 border-t border-line pt-4">
                <input
                  value={override}
                  onChange={(e) => setOverride(e.target.value)}
                  placeholder="Override reason (recorded in the audit log)"
                  className="flex-1 rounded-md border border-line px-3 py-1.5 text-sm outline-none focus:border-ink"
                />
                <button
                  disabled={override.trim().length < 10}
                  onClick={() => act(() => agent.stub.promote(card.id, card.gate.next as RuleStage, override), "Promoted by override.").then(() => setOverride(""))}
                  className="rounded-md border border-enforced px-3 py-1.5 text-sm font-semibold text-enforced disabled:opacity-40"
                >
                  Promote anyway
                </button>
              </div>
            )}
          </div>

          <div>
            <div className="flex items-baseline gap-3">
              <h3 className="text-sm font-semibold">Evidence</h3>
              <Ledger rule={card} />
            </div>
            <p className="mt-1 text-xs text-muted">Label each finding. Real means the code broke the standard; noise means the rule was wrong. Precision is real ÷ labelled.</p>
            {detail && detail.hits.length === 0 && <p className="mt-4 text-sm text-muted">{card.evidence.replayDone ? "It didn't fire on any replayed PR." : "Replay it to collect evidence."}</p>}
            <div className="mt-4 space-y-4">
              {[...byPr].map(([pr, hits]) => (
                <div key={pr} className="rounded-lg border border-line">
                  <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-xs">
                    <a className="font-mono font-medium hover:underline" href={`https://github.com/${state.repo}/pull/${pr}/files`} target="_blank" rel="noreferrer">
                      #{pr}
                    </a>
                    <span className="truncate text-muted">{hits[0].prTitle}</span>

                  </div>
                  {hits.map((h) => (
                    <Hit key={h.id} hit={h} onLabel={(l) => act(() => agent.stub.labelHit(h.id, l))} />
                  ))}
                </div>
              ))}
            </div>
          </div>

          <ExceptionForm ruleId={card.id} act={act} agent={agent} />
        </div>
      </aside>
    </div>
  );
}

function Hit({ hit, onLabel }: { hit: HitRow; onLabel: (l: "real" | "noise" | null) => void }) {
  return (
    <div className="border-b border-line px-3 py-2.5 last:border-0">
      <div className="flex items-center gap-2 text-xs text-muted">
        <span className="font-mono">
          {hit.path || "Whole PR"}
          {hit.line ? `:${hit.line}` : ""}
        </span>
        <span className="text-faint">{hit.source === "replay" ? "replay" : `live check, ${hit.stageAtTime}`}</span>
        {hit.waivedBy && <span className="text-shadow">waived by {hit.waivedBy}</span>}
        <div className="ml-auto flex gap-1">
          {(["real", "noise"] as const).map((l) => (
            <button
              key={l}
              onClick={() => onLabel(hit.label === l ? null : l)}
              aria-pressed={hit.label === l}
              className={`rounded px-2 py-0.5 font-semibold ${hit.label === l ? (l === "real" ? "bg-real text-white" : "bg-noise text-white") : "border border-line text-muted hover:text-ink"}`}
            >
              {l}
            </button>
          ))}
        </div>
      </div>
      <pre className="mt-1.5 overflow-x-auto rounded bg-paper px-2.5 py-1.5 font-mono text-[12px]">{hit.evidence}</pre>
      {hit.message && hit.message !== hit.evidence && <p className="mt-1 text-xs text-muted">{hit.message}</p>}
    </div>
  );
}

function ExceptionForm({ ruleId, act, agent }: { ruleId: string; act: Act; agent: Agent }) {
  const [f, setF] = useState({ paths: "", owner: "", reason: "", days: 30 });
  return (
    <form
      className="rounded-lg border border-dashed border-line p-4"
      onSubmit={(e) => {
        e.preventDefault();
        act(() => agent.stub.addException({ ruleId, ...f }), "Exception granted.").then((id) => id && setF({ paths: "", owner: "", reason: "", days: 30 }));
      }}
    >
      <h3 className="text-sm font-semibold">Grant an exception</h3>
      <p className="mt-1 text-xs text-muted">Waives {ruleId} for matching paths until it expires. Then the rule applies again automatically.</p>
      <div className="mt-3 grid grid-cols-[1fr_1fr_90px] gap-2">
        <input required value={f.paths} onChange={(e) => setF({ ...f, paths: e.target.value })} placeholder="Paths, e.g. legacy/**" className="rounded-md border border-line px-3 py-1.5 font-mono text-sm" />
        <input required value={f.owner} onChange={(e) => setF({ ...f, owner: e.target.value })} placeholder="Owner, e.g. @team-api" className="rounded-md border border-line px-3 py-1.5 text-sm" />
        <input type="number" min={1} max={90} value={f.days} onChange={(e) => setF({ ...f, days: Number(e.target.value) })} aria-label="Days" className="rounded-md border border-line px-3 py-1.5 text-sm" />
      </div>
      <div className="mt-2 flex gap-2">
        <input required minLength={10} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder="Reason" className="flex-1 rounded-md border border-line px-3 py-1.5 text-sm" />
        <button className="rounded-md bg-ink px-3 py-1.5 text-sm font-semibold text-white">Grant for {f.days} days</button>
      </div>
    </form>
  );
}

// ── Other tabs ─────────────────────────────────────────────────────────

function Checks({ state, act, agent }: { state: AgentState; act: Act; agent: Agent }) {
  const [n, setN] = useState("");
  const live = state.rules.filter((r) => r.stage === "shadow" || r.stage === "enforced").length;
  return (
    <section className="mx-auto max-w-4xl px-6 py-8">
      <div className="flex items-end gap-4">
        <div className="flex-1">
          <h2 className="text-2xl font-semibold tracking-tight">PR checks</h2>
          <p className="mt-1 text-sm text-muted">
            The webhook checks every PR with the {live} live rules. Enforced rules can block; shadow rules only record. You can also check any PR by hand.
          </p>
        </div>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => agent.stub.checkPullRequest(Number(n)), `Checking #${n}…`).then(() => setN(""));
          }}
        >
          <input value={n} onChange={(e) => setN(e.target.value.replace(/\D/g, ""))} placeholder="PR #" className="w-24 rounded-md border border-line bg-card px-3 py-2 font-mono text-sm" aria-label="PR number" />
          <button disabled={!n || live === 0} className="rounded-md bg-ink px-4 py-2 text-sm font-semibold text-white disabled:opacity-40">
            Check
          </button>
        </form>
      </div>
      <table className="mt-6 w-full text-sm">
        <thead className="text-left text-xs text-muted">
          <tr className="border-b border-line">
            <th className="py-2 font-medium">PR</th>
            <th className="font-medium">Verdict</th>
            <th className="font-medium">Enforced</th>
            <th className="font-medium">Shadow</th>
            <th className="font-medium">Waived</th>
            <th className="font-medium">When</th>
          </tr>
        </thead>
        <tbody>
          {state.checks.map((c, i) => (
            <tr key={i} className="border-b border-line">
              <td className="py-2.5">
                <a className="font-mono hover:underline" href={c.url ?? `https://github.com/${state.repo}/pull/${c.prNumber}`} target="_blank" rel="noreferrer">
                  #{c.prNumber}
                </a>{" "}
                <span className="text-muted">{c.prTitle}</span>
              </td>
              <td className={c.verdict === "blocked" ? "font-semibold text-enforced" : c.verdict === "warned" ? "text-shadow" : "text-ok"}>{c.verdict}</td>
              <td>{c.enforced}</td>
              <td className="text-shadow">{c.shadow}</td>
              <td>{c.waived}</td>
              <td className="text-muted">{ago(c.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {state.checks.length === 0 && <p className="mt-6 text-sm text-muted">No checks yet.</p>}
    </section>
  );
}

function Exceptions({ state, act, agent }: { state: AgentState; act: Act; agent: Agent }) {
  return (
    <section className="mx-auto max-w-4xl px-6 py-8">
      <h2 className="text-2xl font-semibold tracking-tight">Exceptions</h2>
      <p className="mt-1 text-sm text-muted">Every waiver has an owner, a reason and an expiry. Nothing is waived forever by accident. Grant new ones from a rule or in chat.</p>
      <ul className="mt-6 divide-y divide-line rounded-lg border border-line bg-card">
        {state.exceptions.map((e) => (
          <li key={e.id} className="flex items-start gap-4 px-4 py-3">
            <span className="font-mono text-sm">{e.id}</span>
            <div className="flex-1 text-sm">
              <p>
                <span className="font-mono">{e.ruleId}</span> waived for <span className="font-mono">{e.paths}</span> · owner {e.owner}
              </p>
              <p className="text-muted">{e.reason}</p>
            </div>
            <span className={`text-sm ${e.status === "active" ? "text-shadow" : "text-faint"}`}>{e.status === "active" ? `expires ${until(e.expiresAt)}` : e.status}</span>
            {e.status === "active" && (
              <button onClick={() => act(() => agent.stub.revokeException(e.id), "Revoked.")} className="text-xs text-muted hover:text-noise">
                Revoke
              </button>
            )}
          </li>
        ))}
        {state.exceptions.length === 0 && <li className="px-4 py-6 text-sm text-muted">No exceptions.</li>}
      </ul>
    </section>
  );
}

function Audit({ state }: { state: AgentState }) {
  return (
    <section className="mx-auto max-w-4xl px-6 py-8">
      <h2 className="text-2xl font-semibold tracking-tight">Audit log</h2>
      <p className="mt-1 text-sm text-muted">Every stage change, override, exception and automatic demotion, with who did it.</p>
      <ol className="mt-6 space-y-3">
        {state.audit.map((a, i) => (
          <li key={i} className="grid grid-cols-[110px_130px_1fr] gap-3 text-sm">
            <span className="text-muted">{ago(a.at)}</span>
            <span className={a.actor === "codex-guard" ? "text-shadow" : "font-medium"}>{a.actor}</span>
            <span>
              {a.action}
              {a.detail && <span className="text-muted"> · {a.detail}</span>}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Renders `code` spans from the standards as code. */
function Prose({ text }: { text: string }) {
  return (
    <>
      {text.split(/(`[^`]+`)/g).map((part, i) =>
        part.startsWith("`") && part.endsWith("`") ? (
          <code key={i} className="rounded bg-paper px-1 font-mono text-[0.92em] not-italic">
            {part.slice(1, -1)}
          </code>
        ) : (
          part
        )
      )}
    </>
  );
}

// ── Helpers ────────────────────────────────────────────────────────────

function groupBy<T, K>(items: T[], key: (t: T) => K): Map<K, T[]> {
  const m = new Map<K, T[]>();
  for (const i of items) m.set(key(i), [...(m.get(key(i)) ?? []), i]);
  return m;
}

function ago(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function until(t: number) {
  const d = Math.ceil((t - Date.now()) / 86_400_000);
  return d <= 1 ? "within a day" : `in ${d} days`;
}

