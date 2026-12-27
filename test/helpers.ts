import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { candidateRef, mirrorPath, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { isNotNull } from "drizzle-orm";
import { copyLinearStateToPluginSteps, openPawsStore, type Db } from "../src/db";
import { pawsPaths } from "../src/config";
import { copyMigratedPglite } from "./pglite";
import {
  currentLinearSignInSteps,
  linearSignInSecrets,
  saveLinearSignInSteps,
  type StoredLinearToken,
} from "../src/linear";
import { createLinearSignInAuth } from "../src/source-wiring";

export function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "paws-"));
}

export const EMPTY_CLOSEOUT_POLICY = 'specVersion: "0.1"\nitems: []\n';

export function writeFixturePolicy(repo: string) {
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(repo, ".agents", "closeout.yaml"), EMPTY_CLOSEOUT_POLICY);
}

export function policyFixtureRepo(root: string) {
  const repo = join(root, "origin");
  mkdirSync(repo, { recursive: true });
  writeFixturePolicy(repo);
  for (const args of [
    ["init", "-qb", "main"],
    ["add", "."],
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "Seed",
    ],
  ]) {
    const result = Bun.spawnSync(["git", "-C", repo, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
  return repo;
}

export function seedCandidate(
  pawsRoot: string,
  itemId: string,
  source: string,
  repository: { owner: string; repo: string } = { owner: "fixture", repo: "repository" },
) {
  const mirror = mirrorPath(pawsRoot, repository.owner, repository.repo);
  const ref = candidateRef(itemId);
  const git = (args: string[]) => {
    const child = Bun.spawnSync(["/usr/bin/git", ...args], {
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  };
  if (!existsSync(mirror)) {
    mkdirSync(dirname(mirror), { recursive: true });
    git(["init", "-q", "--bare", mirror]);
  }
  const adopt = () => git(["--git-dir", mirror, "fetch", "-q", source, `+HEAD:${ref}`]);
  adopt();
  return { mirror, ref, adopt, head: () => git(["--git-dir", mirror, "rev-parse", ref]) };
}

export function runnerCheckout(pawsRoot: string, itemId: string): string {
  return join(pawsRoot, "runner-checkouts", itemId);
}

export function cloneRunner(
  repository: { owner: string; repo: string },
  agent: (options: RunAgentOptions) => Promise<RunAgentResult>,
) {
  const git = (args: string[]) => {
    const child = Bun.spawnSync(["/usr/bin/git", ...args]);
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  };
  return async (options: RunAgentOptions): Promise<RunAgentResult> => {
    const mirror = mirrorPath(options.pawsRoot, repository.owner, repository.repo);
    const ref = candidateRef(options.itemId);
    const held = Bun.spawnSync([
      "/usr/bin/git",
      "--git-dir",
      mirror,
      "rev-parse",
      "--verify",
      "-q",
      ref,
    ]);
    if (held.exitCode !== 0) return agent(options);
    const tree = runnerCheckout(options.pawsRoot, options.itemId);
    if (!existsSync(tree)) git(["clone", "-q", "--no-checkout", mirror, tree]);
    git([
      "-C",
      tree,
      "fetch",
      "-q",
      mirror,
      `+${ref}:refs/paws/start`,
      "+refs/remotes/origin/*:refs/remotes/origin/*",
    ]);
    git(["-C", tree, "checkout", "-q", "--detach", "-f", "refs/paws/start"]);
    const result = await agent({ ...options, worktreePath: tree });
    if (options.role === "implementer")
      git(["--git-dir", mirror, "fetch", "-q", tree, `+HEAD:${ref}`]);
    return result;
  };
}

export async function migratedHome(home: string = tempHome()): Promise<string> {
  const dir = pawsPaths(home).pgliteDir;
  if (!existsSync(dir)) await copyMigratedPglite(dir);
  return home;
}

export async function withHomeStore<T>(home: string, work: (store: Db) => Promise<T>): Promise<T> {
  await migratedHome(home);
  const database = await openPawsStore({ url: null, pgliteDir: pawsPaths(home).pgliteDir });
  try {
    return await work(database.store);
  } finally {
    await database.close();
  }
}

export async function storeHomeLinearToken(home: string, token: StoredLinearToken): Promise<void> {
  await withHomeStore(home, (store) => saveLinearSignIn(store, join(home, "secrets"), token));
}

/* Why: A Linear sign-in in the Linear install of the first Linear workspace, which is made when there is none. */
export async function saveLinearSignIn(
  db: Db,
  secretsDir: string,
  token: StoredLinearToken,
): Promise<void> {
  await db.transaction(function* (q) {
    const { workspace } = q.t;
    const found = yield* q.one(
      q.orm.select().from(workspace).where(isNotNull(workspace.linearOrganizationId)).limit(1),
    );
    const id = found?.id ?? "ws";
    const organizationId = found?.linearOrganizationId ?? "org";
    if (!found)
      yield* q.exec(
        q.orm
          .insert(workspace)
          .values({ id, linearOrganizationId: organizationId, name: "Org", createdAt: 1 }),
      );
    const installId = yield* copyLinearStateToPluginSteps(q, id, 1);
    yield* saveLinearSignInSteps(q, {
      installId: installId!,
      token,
      installation: { organizationId, organizationName: "Org", appUserId: "app" },
      secrets: linearSignInSecrets(secretsDir),
      now: 1,
    });
  });
}

export async function readLinearSignIn(db: Db, secretsDir: string) {
  const saved = await db.run((q) => currentLinearSignInSteps(q, secretsDir));
  if (saved === null) return null;
  const { clientId: _, ...token } = saved as StoredLinearToken & { clientId?: unknown };
  return token;
}

/* Why: The Linear token core calls Linear with, from the sign-in saved in the Linear install. */
export function linearSignInAuth(
  db: Db,
  secretsDir: string,
  options: Partial<Parameters<typeof createLinearSignInAuth>[0]> = {},
) {
  return createLinearSignInAuth({
    db,
    secrets: linearSignInSecrets(secretsDir),
    env: { LINEAR_CLIENT_ID: "client-1", LINEAR_CLIENT_SECRET: "secret-1" },
    now: Date.now,
    ...options,
  });
}
