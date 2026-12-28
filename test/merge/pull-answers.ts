import type { GitHubResponse } from "../../packages/plugin-github/src/host-fault";

type Pull = {
  owner: string;
  repo: string;
  number: number;
  branch: string;
  head: string;
  main: string;
  title?: string;
  state?: "open" | "closed";
  createdAt?: string;
};

/* Why: Answers GitHub's reads about one open pull request that is up to date with main. */
export function pullAnswer(path: string, pull: Pull): GitHubResponse | null {
  const { owner, repo, number, branch, head, main } = pull;
  if (path.endsWith("/git/ref/heads/main"))
    return { status: 200, body: { object: { sha: main, type: "commit" } } };
  if (path.includes("/compare/"))
    return {
      status: 200,
      body: {
        status: "ahead",
        merge_base_commit: { sha: main },
        total_commits: 0,
        commits: [],
      },
    };
  if (!path.endsWith(`/pulls/${number}`)) return null;
  const from = { full_name: `${owner}/${repo}` };
  return {
    status: 200,
    body: {
      number,
      html_url: `https://github.com/${owner}/${repo}/pull/${number}`,
      title: pull.title ?? "Change",
      body: "",
      user: { login: "paws[bot]", type: "Bot" },
      state: pull.state ?? "open",
      merged: false,
      mergeable: true,
      mergeable_state: "clean",
      created_at: pull.createdAt ?? "2026-01-01T00:00:00Z",
      head: { ref: branch, sha: head, repo: from },
      base: { ref: "main", sha: main, repo: from },
    },
  };
}
