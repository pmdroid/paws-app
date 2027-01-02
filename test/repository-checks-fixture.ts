import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { putWorkspaceUser, syncWorkspaceMember, type Db } from "../src/db";
import { verifyStageInfo } from "../src/loop";
import type { RepositoryChecksView } from "../src/dashboard";
import { createRepositoryChecksHandler } from "../src/repository-checks";
import { parseRepositoryConfig } from "../src/repository-config";
import type { WorkspacePrincipal } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closers: (() => unknown)[] = [];
export async function closeRepositoryChecks(): Promise<void> {
  for (const close of closers.splice(0).reverse()) await close();
}

const command = (id: string, extra = "") =>
  `  - { id: ${id}, kind: command, gate: beforePR, exec: [${id}], timeoutSeconds: 30${extra} }\n`;
export const POLICY = `specVersion: "0.1"
imports:
  - { as: web, path: apps/web/checks.yaml }
items:
${command("test", ', paths: ["**"], except: ["docs/**"]')}${command("types")}${command("plan", ', paths: ["infra/**"], optional: true')}\
  - { id: blackbox, kind: black-box-verifier, gate: beforePR, after: [test], paths: ["src/**"], config: {} }
profiles:
  docs: { skip: [types], add: [plan] }
`;
export const CONFIG = `version: 1
agents:
  presets: { small: { implementer: { agent: claude, model: haiku }, reviewer: { agent: codex } } }
  routing:
    - { name: docs, preset: small, paths: ["docs/**"], max_files: 3, max_lines: 50, checks: docs }
    - { name: wide, preset: small, paths: ["**"], max_files: 30, max_lines: 500 }
    - { name: lost, preset: small, paths: ["**"], max_files: 30, max_lines: 500, checks: gone }
merge:
  high_risk_paths: ["docs/legal/**"]
`;
export const FILES = {
  ".agents/closeout.yaml": POLICY,
  "apps/web/checks.yaml": `specVersion: "0.1"\nitems:\n${command("e2e", ', paths: ["apps/web/**"]')}`,
};

export function repositoryWith(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "paws-repository-checks-"));
  closers.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" }).toString().trim();
  const commit = (changed: Record<string, string>) => {
    for (const [path, text] of Object.entries(changed)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git("-C", repo, "add", ".");
    git("-C", repo, "-c", "user.name=A", "-c", "user.email=a@b.c", "commit", "-qm", "change");
    return git("-C", repo, "rev-parse", "HEAD");
  };
  git("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  git("clone", "-q", join(root, "origin.git"), repo);
  const main = commit(files);
  git("-C", repo, "push", "-q", "origin", "HEAD:main");
  return { repo, main, commit };
}

export async function workspace(): Promise<{ db: Db; as(userId: string): WorkspacePrincipal }> {
  const store = await tempStore();
  closers.push(() => store.close());
  const { db } = store;
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws-1", linearOrganizationId: "org-1", name: "Workspace", createdAt: 1 }),
  );
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: "ws-1", repository: "acme/web", teamId: "team" }),
  );
  for (const [name, role, teamIds] of [
    ["ada", "admin", []],
    ["bea", "member", ["team"]],
    ["cy", "member", ["other"]],
  ] as const) {
    const userId = await putWorkspaceUser(db, {
      id: name,
      linearUserId: `linear-${name}`,
      name,
      email: `${name}@example.invalid`,
    });
    await syncWorkspaceMember(db, {
      workspaceId: "ws-1",
      userId,
      role,
      active: true,
      teamIds: [...teamIds],
      now: 1,
    });
  }
  return { db, as: (userId) => ({ workspaceId: "ws-1", userId }) as WorkspacePrincipal };
}

export async function opened(files: Record<string, string>, config: string | null = CONFIG) {
  const git = repositoryWith(files);
  const { db, as } = await workspace();
  const parsed =
    config === null
      ? { ...parseRepositoryConfig(""), missing: true as const }
      : parseRepositoryConfig(config);
  const read = { ...parsed, mainCommit: git.main };
  const configs = new Map<string, unknown>();
  const handler = createRepositoryChecksHandler({
    store: db,
    mirror: () => git.repo,
    readConfig: async () => read,
    plugin: ({ id, stage }) => {
      configs.set(id, stage.config);
      return verifyStageInfo(
        [],
        { id, stage },
        {
          missing: async () => "which isn't installed.",
        },
      );
    },
  });
  const ask = (path: string, userId = "bea", init?: RequestInit) =>
    handler(new Request(`https://paws.example.test/api/repositories${path}`, init), as(userId));
  const view = async (query = "", userId?: string) => {
    const response = await ask(`/acme/web/checks${query}`, userId);
    if (response.status !== 200) throw new Error(`The checks answered ${response.status}.`);
    return (await response.json()) as RepositoryChecksView;
  };
  return { ...git, handler, ask, view, read, configs };
}
