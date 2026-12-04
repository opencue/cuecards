import { execFileSync } from "node:child_process";

type Review = {
  user?: { login: string; type: string };
  state: string;
  commit_id?: string;
};

const catalogPaths = new Set([
  "web/src/skill-catalog.json",
  "web/src/fork-skill-listings.json",
]);
const sourceRefreshBranch = /^automation\/(cue-source-refresh|fork-skill-refresh)-\d+-\d+$/;
export const sourceRefreshPath = (path: string) =>
  catalogPaths.has(path) || /^profiles\/[a-z\d][a-z\d-]*\/profile\.yaml$/.test(path);

type Pull = {
  number: number; draft: boolean; state: string; mergeable: boolean | null; changed_files: number;
  base: { ref: string }; head: { ref: string; sha: string; repo?: { full_name: string } };
  user: { login: string; type: string };
};

export function sourceRefreshKind({ head, user }: Pick<Pull, "head" | "user">, repo: string) {
  if (user.type !== "Bot" || head.repo?.full_name !== repo) return;
  if (user.login === "github-actions[bot]" && sourceRefreshBranch.test(head.ref)) return "external";
  if (user.login === "dependabot[bot]") {
    return /^dependabot\/submodules\/(resources\/(skills|mcps))-[0-9a-f]{7,40}$/.exec(head.ref)?.[1];
  }
}

export function sourceRefreshFile(kind: string, file: { filename: string; status: string }) {
  return file.status === "modified" &&
    (kind === "external" ? sourceRefreshPath(file.filename) : file.filename === kind);
}

export function canMerge({ head, author, trusted, reviews, ci }: {
  head: string; author: string; trusted: Set<string>; reviews: Review[]; ci: string | null;
}) {
  if (ci !== "success") return false;
  // The reviews API orders chronologically; comments do not withdraw a verdict.
  const latest = new Map<string, Review>();
  for (const review of reviews) {
    const user = review.user;
    if (user?.type === "User" && user.login !== author && trusted.has(user.login)
      && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) {
      latest.set(user.login, review);
    }
  }
  return [...latest.values()].every(review => review.state !== "CHANGES_REQUESTED")
    && [...latest.values()].some(review => review.state === "APPROVED" && review.commit_id === head);
}

if (import.meta.main) {
  const repo = process.env.GITHUB_REPOSITORY;
  const base = process.env.BASE_BRANCH;
  if (!repo || !base) throw new Error("Missing GitHub repository or base branch");
  function api<T>(...args: string[]): T {
    return JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", timeout: 30_000 }));
  }
  function pages<T>(endpoint: string, ...args: string[]): T[] {
    return api<T[][]>("--paginate", "--slurp", "--method", "GET", endpoint, "-F", "per_page=100", ...args).flat();
  }
  const prefix = `repos/${repo}`;
  const pulls = pages<Pull>(`${prefix}/pulls`, "-f", "state=open", "-f", `base=${base}`);
  for (const pull of pulls) {
    const kind = sourceRefreshKind(pull, repo);
    if (!kind) continue;
    const { number, head: candidate } = pull;
    const endpoint = `${prefix}/pulls/${number}`;
    const pr = api<Pull>(endpoint);
    const hold = (reason: string) => console.log(`- #${number}: kept open — ${reason}.`);
    if (sourceRefreshKind(pr, repo) !== kind || pr.draft || pr.state !== "open" || pr.mergeable !== true ||
      pr.base.ref !== base || pr.head.sha !== candidate.sha || pr.head.ref !== candidate.ref) {
      hold("PR changed, is a draft, or is not mergeable");
      continue;
    }
    const files = pages<{ filename: string; status: string }>(`${endpoint}/files`);
    if (!files.length || files.length !== pr.changed_files ||
      files.some(file => !sourceRefreshFile(kind, file))) {
      hold("changes outside the source refresh");
      continue;
    }
    if (kind !== "external") {
      const { submodule_git_url: url } = api<{ submodule_git_url?: string }>(
        "--method", "GET", `${prefix}/contents/${kind}`, "-f", `ref=${pr.head.sha}`,
      );
      if (!url) {
        hold("the changed path is no longer a Git submodule");
        continue;
      }
    }
    const { workflow_runs: runs } = api<{ workflow_runs: {
      head_sha: string; status: string; conclusion: string | null; pull_requests: { number: number }[];
    }[] }>(
      "--method", "GET", `${prefix}/actions/workflows/ci.yml/runs`,
      "-f", "event=pull_request", "-f", `head_sha=${pr.head.sha}`,
    );
    const ci = runs.find(run => run.head_sha === pr.head.sha && run.pull_requests.some(pull => pull.number === number));
    if (ci?.status !== "completed" || ci.conclusion !== "success") {
      hold("CI has not passed on this exact revision");
      continue;
    }
    const checks = pages<{ check_runs: { status: string; conclusion: string | null }[] }>(
      `${prefix}/commits/${pr.head.sha}/check-runs`,
    ).flatMap(page => page.check_runs);
    if (!checks.length || checks.some(check =>
      check.status !== "completed" || !["success", "skipped", "neutral"].includes(check.conclusion ?? ""),
    )) {
      hold("another check has not passed");
      continue;
    }
    const reviews = pages<Review>(`${endpoint}/reviews`);
    const trusted = new Set<string>();
    for (const login of new Set(reviews.flatMap(review => review.user?.type === "User" &&
      review.user.login !== pr.user.login ? [review.user.login] : []))) {
      const { permission } = api<{ permission: string }>(
        `${prefix}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      if (["write", "maintain", "admin"].includes(permission)) trusted.add(login);
    }
    if (!canMerge({ head: pr.head.sha, author: pr.user.login, ci: ci.conclusion, trusted, reviews })) {
      hold("needs an independent write-access approval on this exact revision");
      continue;
    }
    const merge = api<{ merged: boolean; message: string }>("--method", "PUT", `${endpoint}/merge`,
      "-f", "merge_method=squash", "-f", `sha=${pr.head.sha}`);
    if (!merge.merged) throw new Error(`Could not merge #${number}: ${merge.message}`);
    console.log(`- #${number}: merged by the source refresh bot.`);
    // GITHUB_TOKEN pushes do not trigger the usual main-branch workflows.
    for (const workflow of ["ci.yml", ...(files.some(file => file.filename.startsWith("profiles/"))
      ? ["deploy-landing.yml"] : [])]) {
      execFileSync("gh", ["workflow", "run", workflow, "--repo", repo, "--ref", base],
        { stdio: ["ignore", "ignore", "inherit"], timeout: 30_000 });
      console.log(`- Dispatched ${workflow} on ${base}.`);
    }
  }
}
