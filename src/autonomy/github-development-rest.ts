import { randomUUID } from "node:crypto";
import type {
  GitHubDevelopmentAdapters,
  GitHubDevelopmentEvidence,
  GitHubDevelopmentIssue,
  GitHubDevelopmentPatch,
  GitHubWorkflowFailure,
} from "./github-development-agent.js";

export interface GitHubDevelopmentRestOptions {
  owner: string;
  repository: string;
  baseBranch: string;
  /** Host-only credential provider. Never pass this token to a model or log it. */
  getInstallationToken(signal: AbortSignal): Promise<string>;
  fetch?: typeof fetch;
}

interface GitHubIssueResponse {
  number?: number;
  title?: string;
  body?: string | null;
  html_url?: string;
  state?: string;
  pull_request?: unknown;
}
interface GitHubWorkflowRunResponse {
  id?: number;
  name?: string | null;
  html_url?: string;
  status?: string;
  conclusion?: string | null;
}
interface GitHubWorkflowJobResponse {
  jobs?: Array<{ name?: string; conclusion?: string | null; steps?: Array<{ name?: string; conclusion?: string | null }> }>;
}
interface GitHubRefResponse { object?: { sha?: string } }
interface GitHubContentResponse { sha?: string }
interface GitHubPullResponse { html_url?: string; number?: number }

function validSegment(value: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(value) && value !== "." && value !== "..";
}

function evidence(summary: string): GitHubDevelopmentEvidence {
  return { id: "github-host-" + randomUUID(), source: "host", summary };
}

/**
 * Concrete GitHub REST adapters for the non-model host. Authentication is
 * resolved per operation; tokens are never returned in adapter results.
 * Patch application writes only the dedicated agent branch and never merges.
 */
export function createGitHubDevelopmentRestAdapters(
  options: GitHubDevelopmentRestOptions,
): Pick<GitHubDevelopmentAdapters,
  "getIssue" | "getWorkflowFailure" | "createBranch" | "applyPatch" | "createPullRequest"
> {
  if (!validSegment(options.owner) || !validSegment(options.repository) || !validSegment(options.baseBranch)) {
    throw new Error("GitHub owner, repository, and base branch must be valid path segments.");
  }
  const request = async <T>(path: string, init: RequestInit, signal: AbortSignal): Promise<T> => {
    const token = await options.getInstallationToken(signal);
    if (!token || token.trim().length < 10 || /[\r\n]/.test(token)) {
      throw new Error("GitHub host credential provider returned an invalid token.");
    }
    const response = await (options.fetch ?? fetch)(
      "https://api.github.com/repos/" + options.owner + "/" + options.repository + path,
      {
        ...init,
        signal,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: "Bearer " + token,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
      },
    );
    if (!response.ok) {
      // Do not include response bodies or headers: GitHub errors can echo sensitive input.
      throw new Error("GitHub API request failed with HTTP " + response.status + ".");
    }
    return await response.json() as T;
  };

  return {
    async getIssue(issueId, signal): Promise<GitHubDevelopmentIssue> {
      if (!/^\d+$/.test(issueId)) throw new Error("Issue ID must be numeric.");
      const result = await request<GitHubIssueResponse>("/issues/" + issueId, { method: "GET" }, signal);
      if (result.pull_request || result.number !== Number(issueId) ||
          typeof result.title !== "string" || typeof result.html_url !== "string" ||
          (result.state !== "open" && result.state !== "closed")) {
        throw new Error("GitHub returned an invalid issue record.");
      }
      return {
        id: issueId,
        title: result.title,
        body: typeof result.body === "string" ? result.body.slice(0, 20_000) : "",
        url: result.html_url,
        state: result.state,
      };
    },

    async getWorkflowFailure(runId, signal): Promise<GitHubWorkflowFailure> {
      if (!/^\d+$/.test(runId)) throw new Error("Workflow run ID must be numeric.");
      const [run, jobs] = await Promise.all([
        request<GitHubWorkflowRunResponse>("/actions/runs/" + runId, { method: "GET" }, signal),
        request<GitHubWorkflowJobResponse>("/actions/runs/" + runId + "/jobs?per_page=100", { method: "GET" }, signal),
      ]);
      if (run.id !== Number(runId) || run.status !== "completed" ||
          !["failure", "timed_out", "action_required"].includes(run.conclusion ?? "") ||
          typeof run.html_url !== "string" || !Array.isArray(jobs.jobs)) {
        throw new Error("Workflow run is not a completed failure or returned invalid job data.");
      }
      const failedJobs = jobs.jobs.filter(job => job.conclusion && job.conclusion !== "success" && job.conclusion !== "skipped")
        .map(job => ({
          name: (job.name ?? "unnamed job").slice(0, 200),
          conclusion: (job.conclusion ?? "unknown").slice(0, 80),
        }));
      return {
        runId,
        workflow: (run.name ?? "GitHub Actions workflow").slice(0, 200),
        conclusion: run.conclusion ?? "failure",
        url: run.html_url,
        failedJobs,
      };
    },

    async createBranch(input, signal): Promise<GitHubDevelopmentEvidence[]> {
      if (!/^\d+$/.test(input.issueId) || input.branch !== "agent/issue-" + input.issueId + "-repair") {
        throw new Error("Branch name does not match the protected agent branch format.");
      }
      const base = await request<GitHubRefResponse>(
        "/git/ref/heads/" + encodeURIComponent(options.baseBranch),
        { method: "GET" },
        signal,
      );
      const sha = base.object?.sha;
      if (!sha || !/^[a-f0-9]{40}$/i.test(sha)) throw new Error("Base branch did not return a valid commit SHA.");
      await request("/git/refs", {
        method: "POST",
        body: JSON.stringify({ ref: "refs/heads/" + input.branch, sha }),
      }, signal);
      return [evidence("Created dedicated branch " + input.branch + " from " + options.baseBranch + ".")];
    },

    async applyPatch(input, signal): Promise<GitHubDevelopmentEvidence[]> {
      if (!/^agent\/issue-\d+-repair$/.test(input.branch)) throw new Error("Patch target is not an agent repair branch.");
      if (!input.patch.files.length || input.patch.files.length > 100) throw new Error("Patch file count is outside the allowed range.");
      const seen = new Set<string>();
      let totalBytes = 0;
      const treeEntries: Array<{ path: string; mode: "100644"; type: "blob"; content: string }> = [];
      for (const file of input.patch.files) {
        const normalized = file.path.replaceAll("\\", "/");
        const canonicalPath = normalized.toLowerCase();
        if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) ||
            normalized.split("/").some(part => !part || part === "." || part === "..") ||
            /(^|\/)\.git(\/|$)/i.test(normalized) ||
            /(^|\/)(\.env($|\.)|id_rsa|id_ed25519|credentials?\.json$)/i.test(normalized) ||
            seen.has(canonicalPath)) {
          throw new Error("Patch contains an unsafe or duplicate file path.");
        }
        seen.add(canonicalPath);
        totalBytes += Buffer.byteLength(file.content, "utf8");
        if (totalBytes > 1_000_000) throw new Error("Patch exceeds the 1 MB content limit.");
        treeEntries.push({ path: normalized, mode: "100644", type: "blob", content: file.content });
      }

      // Build one Git tree and one commit, then advance the repair branch once.
      // This prevents a failed multi-file patch from leaving a partially updated branch.
      const branchRef = await request<GitRefResponse>(
        "/git/ref/heads/" + encodeURIComponent(input.branch),
        { method: "GET" },
        signal,
      );
      const parentSha = branchRef.object?.sha;
      if (!parentSha || !/^[a-f0-9]{40}$/i.test(parentSha)) {
        throw new Error("Repair branch did not return a valid parent commit SHA.");
      }
      const baseCommit = await request<{ tree?: { sha?: string } }>(
        "/git/commits/" + parentSha,
        { method: "GET" },
        signal,
      );
      const baseTreeSha = baseCommit.tree?.sha;
      if (!baseTreeSha || !/^[a-f0-9]{40}$/i.test(baseTreeSha)) {
        throw new Error("Repair branch parent did not return a valid base tree SHA.");
      }
      const tree = await request<{ sha?: string }>("/git/trees", {
        method: "POST",
        body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
      }, signal);
      if (!tree.sha || !/^[a-f0-9]{40}$/i.test(tree.sha)) {
        throw new Error("GitHub did not confirm creation of the patch tree.");
      }
      const commit = await request<{ sha?: string }>("/git/commits", {
        method: "POST",
        body: JSON.stringify({
          message: "feat(autonomy): apply verified repair patch",
          tree: tree.sha,
          parents: [parentSha],
        }),
      }, signal);
      if (!commit.sha || !/^[a-f0-9]{40}$/i.test(commit.sha)) {
        throw new Error("GitHub did not confirm creation of the patch commit.");
      }
      const updated = await request<{ object?: { sha?: string } }>(
        "/git/refs/heads/" + encodeURIComponent(input.branch),
        { method: "PATCH", body: JSON.stringify({ sha: commit.sha, force: false }) },
        signal,
      );
      if (updated.object?.sha !== commit.sha) {
        throw new Error("GitHub did not confirm the atomic repair-branch update.");
      }
      return [evidence("Atomically committed " + treeEntries.length + " validated file(s) to " + input.branch + ".")];
    },

    async createPullRequest(input, signal): Promise<{ url: string; evidence: GitHubDevelopmentEvidence[] }> {
      if (!/^agent\/issue-\d+-repair$/.test(input.branch) ||
          input.branch !== "agent/issue-" + input.issue.id + "-repair") {
        throw new Error("Pull request head does not match the issue's dedicated repair branch.");
      }
      const result = await request<GitHubPullResponse>("/pulls", {
        method: "POST",
        body: JSON.stringify({
          title: input.title.slice(0, 250),
          body: input.body.slice(0, 60_000),
          head: input.branch,
          base: options.baseBranch,
          draft: true,
          maintainer_can_modify: false,
        }),
      }, signal);
      if (!result.html_url || !/^https:\/\/github\.com\//.test(result.html_url) || !result.number) {
        throw new Error("GitHub did not confirm pull request creation.");
      }
      return {
        url: result.html_url,
        evidence: [evidence("Opened draft pull request #" + result.number + ".")],
      };
    },
  };
}
