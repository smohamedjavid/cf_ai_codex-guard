import type { ChangedFile, PullRequest } from "./engine/rules";

/**
 * A small GitHub REST client. The token is a Worker secret and never reaches
 * a prompt. Without a token it still reads public repos (at GitHub's lower
 * unauthenticated rate limit), which is enough for replay demos.
 */

const API = "https://api.github.com";

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Seconds until the rate limit resets, when GitHub said so. */
    readonly retryAfter?: number
  ) {
    super(message);
  }
}

export class GitHub {
  constructor(private token?: string) {}

  private async req<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "codex-guard",
        "x-github-api-version": "2022-11-28",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers
      }
    });
    if (!res.ok) {
      const reset = res.headers.get("x-ratelimit-reset");
      const retryAfter = res.headers.get("retry-after");
      const wait = retryAfter ? Number(retryAfter) : reset ? Math.max(0, Number(reset) - Date.now() / 1000) : undefined;
      const limited = (res.status === 403 || res.status === 429) && (res.headers.get("x-ratelimit-remaining") === "0" || retryAfter !== null);
      if (limited) {
        const mins = wait === undefined ? null : Math.max(1, Math.ceil(wait / 60));
        const when = mins === null ? "later" : `in about ${mins} minute${mins === 1 ? "" : "s"}`;
        const hint = this.token ? "" : " Without a GitHub token the limit is 60 requests an hour; set GITHUB_TOKEN to raise it.";
        throw new GitHubError(`GitHub's rate limit was reached. Try again ${when}.${hint}`, res.status, wait);
      }
      throw new GitHubError(`GitHub ${res.status} on ${path}: ${(await res.text()).slice(0, 200)}`, res.status, wait);
    }
    return (await res.json()) as T;
  }

  /** The most recently merged PRs: the code this team already accepted. */
  async listMergedPulls(repo: string, count: number): Promise<number[]> {
    // The API can't sort by merge time. Sorting by last update and reading one page past the count
    // gets the recently merged ones (a merge is an update); then sort by merged_at ourselves.
    const merged: Array<{ number: number; at: string }> = [];
    for (let page = 1; merged.length < count * 2 && page <= 5; page++) {
      const pulls = await this.req<Array<{ number: number; merged_at: string | null }>>(
        `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`
      );
      if (pulls.length === 0) break;
      for (const p of pulls) if (p.merged_at) merged.push({ number: p.number, at: p.merged_at });
    }
    return merged.sort((a, b) => b.at.localeCompare(a.at)).slice(0, count).map((p) => p.number);
  }

  async getPull(repo: string, number: number): Promise<PullRequest> {
    const pr = await this.req<{
      number: number;
      title: string;
      user: { login: string } | null;
      head: { sha: string };
      html_url: string;
    }>(`/repos/${repo}/pulls/${number}`);
    const files: ChangedFile[] = [];
    // GitHub lists at most 3,000 files (30 pages). A PR at that cap may have more we can't see.
    let truncated = false;
    for (let page = 1; page <= 30; page++) {
      const batch = await this.req<Array<{ filename: string; status: ChangedFile["status"]; patch?: string; additions?: number }>>(
        `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`
      );
      files.push(...batch.map((f) => ({ path: f.filename, status: f.status, patch: f.patch, additions: f.additions })));
      if (batch.length < 100) break;
      if (page === 30) truncated = true;
    }
    // The files endpoint always reads the PR's current head. If a push landed while we paged through it,
    // what we read may mix two commits: refuse, and let the caller retry against one consistent head.
    const after = await this.req<{ head: { sha: string } }>(`/repos/${repo}/pulls/${number}`);
    if (after.head.sha !== pr.head.sha) throw new GitHubError(`PR #${number} moved to a new commit during the check.`, 409);
    return {
      number: pr.number,
      title: pr.title,
      author: pr.user?.login ?? "unknown",
      headSha: pr.head.sha,
      url: pr.html_url,
      files,
      truncated
    };
  }

  /** One review per check, with inline comments where a line is known. */
  async postReview(
    repo: string,
    number: number,
    sha: string,
    body: string,
    comments: Array<{ path: string; line: number; body: string }>
  ) {
    return this.req(`/repos/${repo}/pulls/${number}/reviews`, {
      method: "POST",
      body: JSON.stringify({ commit_id: sha, event: "COMMENT", body, comments: comments.slice(0, 50).map((c) => ({ ...c, side: "RIGHT" })) })
    });
  }

  async setStatus(repo: string, sha: string, state: "success" | "failure" | "pending", description: string, targetUrl?: string) {
    return this.req(`/repos/${repo}/statuses/${sha}`, {
      method: "POST",
      body: JSON.stringify({ state, description: description.slice(0, 140), context: "codex-guard", target_url: targetUrl })
    });
  }
}

/** Verify GitHub's X-Hub-Signature-256 over the raw body, in constant time. */
export async function verifyWebhook(secret: string, rawBody: string, signatureHeader: string | null): Promise<boolean> {
  if (!secret || !signatureHeader?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const given = signatureHeader.slice("sha256=".length);
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

/**
 * GitHub owners are letters, digits and single hyphens (no "--", no leading or trailing hyphen).
 * That rule is what makes agentNameFor's "owner--repo" unambiguous: the first "--" ends the owner.
 */
export function isRepoName(s: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(s);
}

/**
 * Which repositories this deployment may govern: ALLOWED_REPOS, comma-separated, "owner/name" or
 * "owner/*". Empty means none, except in local dev (ALLOW_UNAUTHENTICATED=true), where any repo is allowed.
 */
export function repoAllowed(repo: string, env: { ALLOWED_REPOS?: string; ALLOW_UNAUTHENTICATED?: string }): boolean {
  const list = (env.ALLOWED_REPOS ?? "").split(",").map((r) => r.trim().toLowerCase()).filter(Boolean);
  if (list.length === 0) return env.ALLOW_UNAUTHENTICATED === "true";
  const [owner] = repo.toLowerCase().split("/");
  return list.includes(repo.toLowerCase()) || list.includes(`${owner}/*`);
}
