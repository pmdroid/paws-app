import { git } from "../acp";
import { hostAddress } from "../core";
import { readyValue } from "../git";
import type { CodeHost, HostCall, HostThread, MergedChange } from "../plugins";
import type { Source, StoredFinding } from "./types";

export const DEFAULT_SINCE_DAYS = 90;

const MAX_SOURCE_CHARS = 20_000;
const DAY_MS = 86_400_000;

export type ProbeHost = Pick<CodeHost, "changes" | "mergedSince" | "threads">;

/* Why: A host gives no list at all when a busy repository has more than it reads, so ask for the newer half. */
async function mergedChanges(
  host: ProbeHost,
  repository: string,
  since: number,
  call: HostCall,
): Promise<MergedChange[]> {
  if (!host.mergedSince) return [];
  const now = Date.now();
  for (let window = now - since; ; window /= 2) {
    const merged = await host.mergedSince(repository, now - window, call);
    if (merged.known) return [...merged.value];
    if (merged.retryAt !== undefined || window < 2 * DAY_MS) throw new Error(merged.reason);
  }
}

/* Why: A host that can't list merged changes or their threads still gives rules from the documents. */
export async function collectPullSources(input: {
  host: ProbeHost;
  repository: string;
  since: Date;
  signal?: AbortSignal;
}): Promise<{ pulls: MergedChange[]; sources: Omit<Source, "id">[] }> {
  const { host, repository } = input;
  const call = input.signal ? { signal: input.signal } : {};
  const pulls = await mergedChanges(host, repository, input.since.getTime(), call);
  const sources: Omit<Source, "id">[] = [];
  for (const { change, title, url } of pulls) {
    const pull = change.number;
    for (const comment of readyValue(await host.changes.comments(change, call))) {
      if (comment.kind !== "conversation" || !comment.body.trim()) continue;
      sources.push({
        kind: "pull_comment",
        url: comment.url,
        title: `#${pull} ${title}: comment by ${comment.author?.login ?? "unknown"}`,
        text: clip(comment.body),
        pull,
      });
    }
    const threads = await host.threads?.list(change, call);
    if (threads && !threads.known) throw new Error(threads.reason);
    for (const thread of threads?.value ?? []) {
      const comments = thread.comments.filter((comment) => comment.body.trim());
      const first = comments[0];
      if (!first) continue;
      sources.push({
        kind: "review_thread",
        url: first.url || url,
        title: `#${pull} ${title}: review thread${where(thread)}, ${thread.resolved ? "resolved" : "unresolved"}`,
        text: clip(
          comments
            .map((comment) => `${comment.author?.login ?? "unknown"}: ${comment.body}`)
            .join("\n\n"),
        ),
        pull,
      });
    }
  }
  return { pulls, sources };
}

const where = ({ path, line }: HostThread) => (path ? ` on ${path}${line ? `:${line}` : ""}` : "");

export function isRuleDoc(path: string): boolean {
  if (path === "AGENTS.md" || path === "CLAUDE.md") return true;
  if (path.startsWith("docs/") && path.endsWith(".md")) return true;
  return /^\.agents\/skills\/.+\/SKILL\.md$/.test(path);
}

/* Why: `AGENTS.md`, `CLAUDE.md`, `docs/**\/*.md` and `.agents/skills/**\/SKILL.md` at `commit` in
 * `gitDir`. Each line is numbered so the distill turn can cite it.
 */
export async function collectDocSources(input: {
  gitDir: string;
  commit: string;
  owner: string;
  repo: string;
}): Promise<Omit<Source, "id">[]> {
  const listed = await git([
    "--git-dir",
    input.gitDir,
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    input.commit,
  ]);
  const paths = listed.split("\0").filter(isRuleDoc).sort();
  const repository = `${input.owner}/${input.repo}`;
  const sources: Omit<Source, "id">[] = [];
  for (const path of paths) {
    const text = await git(["--git-dir", input.gitDir, "show", `${input.commit}:${path}`]);
    if (!text.trim()) continue;
    sources.push({
      kind: "doc",
      url: hostAddress("file", { repository, commit: input.commit, path }) ?? path,
      title: path,
      text: clip(
        text
          .split("\n")
          .map((line, index) => `${index + 1}: ${line}`)
          .join("\n"),
      ),
      path,
    });
  }
  return sources;
}

export function findingSources(findings: readonly StoredFinding[]): Omit<Source, "id">[] {
  const seen = new Set<string>();
  const sources: Omit<Source, "id">[] = [];
  for (const { task, check, head, finding } of findings) {
    const key = `${finding.location}\0${finding.explanation}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({
      kind: "closeout_finding",
      url: `closeout:${task}/${check}@${head.slice(0, 12)}`,
      title: `Closeout ${check} finding (${finding.severity}) in ${task} at ${finding.location}`,
      text: clip(`${finding.explanation}\n\nEvidence: ${finding.evidence}`),
    });
  }
  return sources;
}

export function numberSources(sources: readonly Omit<Source, "id">[]): Source[] {
  return sources.map((source, index) => ({ id: `S${index + 1}`, ...source }));
}

function clip(text: string): string {
  return text.length <= MAX_SOURCE_CHARS ? text : `${text.slice(0, MAX_SOURCE_CHARS)}\n[…]`;
}
