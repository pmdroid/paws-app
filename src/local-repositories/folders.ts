import { checkoutPolicyFiles, createGitReader, loadMemoryPolicy } from "../closeout-spec";
import { readMirrorRepositoryConfig } from "../repository-config";
import { basename, resolve } from "node:path";
import { isLocalRepository, ulid, type LocalRepositoryId, type RepositoryId } from "../core";
import {
  addLocalRepositorySteps,
  localRepositorySteps,
  listLocalRepositoriesSteps,
  removeLocalRepositorySteps,
  storedWorkspaceModeSteps,
  type Db,
} from "../db";
import { createCopyCommits, createLocalAccess } from "./access";
import { createLocalAcceptance } from "./acceptance";
import { previewPolicyPatch, type PolicyProposal } from "./policy-patch";
import { createFolderBrowser } from "./browse";
import { createFolderCopies } from "./copies";
import { createReturnedChanges } from "./returned";
import type { FolderCheck, FolderRefusal, LocalRepository } from "./types";

const MAX_NAME = 100;
const MAX_PATH_BYTES = 2048;

type Actor = Readonly<{ workspaceId: string; userId: string }>;

export type RegisterFolder = Readonly<{
  actor: Actor;
  expectedHead?: string;
  path: string;
  // Invariant: Null means the branch that is checked out in the folder.
  branch: string | null;
  // Invariant: Null means the folder's own name.
  name: string | null;
}>;

export type RegisterResult =
  | Readonly<{ ok: true; repository: LocalRepository }>
  | Readonly<{ ok: false; reason: FolderRefusal | "taken" | "invalid"; message: string }>;

export type LocalRepositories = ReturnType<typeof createLocalRepositories>;

const invalid = (message: string) => ({ ok: false, reason: "invalid", message }) as const;

function visibleName(asked: string | null, path: string): string {
  return (asked?.trim() || basename(path)).replace(/\p{Cc}/gu, " ").slice(0, MAX_NAME);
}

export function createLocalRepositories(options: {
  store: Db;
  root: string;
  now?: () => number;
  uid?: number;
  home?: string;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const copies = createFolderCopies({
    root: options.root,
    ...(options.uid === undefined ? {} : { uid: options.uid }),
  });

  async function register(input: RegisterFolder, signal?: AbortSignal): Promise<RegisterResult> {
    // Security: Only a Paws on the owner's own computer may read folders there.
    if ((await store.run(storedWorkspaceModeSteps)) !== "local")
      return invalid("Only a Paws that runs without sign-in can use a folder on its computer.");
    if (!input.path.startsWith("/"))
      return invalid("Give the folder's full path, starting with /.");
    const path = resolve(input.path);
    if (Buffer.byteLength(path) > MAX_PATH_BYTES) return invalid("The folder's path is too long.");
    const name = visibleName(input.name, path);
    if (!name) return invalid("Give the folder a name.");
    const id: LocalRepositoryId = `local:${ulid(now())}`;
    // Security: Only what a person can type around a name by mistake. A branch can end in other spaces.
    const branch = input.branch?.replace(/^[ \t]+|[ \t]+$/g, "") || null;
    let kept = false;
    try {
      const check = await copies.read({ id, path, branch }, signal);
      if (!check.usable) return { ok: false, reason: check.reason, message: check.message };
      if (input.expectedHead && input.expectedHead !== check.head)
        return invalid("The branch changed. Inspect it again before adding the project.");
      const repository = {
        id,
        workspaceId: input.actor.workspaceId,
        name,
        path,
        branch: check.branch,
        registeredAt: now(),
      };
      const taken = await store.transaction((q) =>
        addLocalRepositorySteps(q, { ...repository, actorId: input.actor.userId }),
      );
      if (taken)
        return {
          ok: false,
          reason: "taken",
          message:
            taken === "path"
              ? "This folder is already in Paws. Remove it first to choose another branch."
              : `Another folder in Paws is already called ${name}. Remove that one first, or rename this folder.`,
        };
      kept = true;
      return { ok: true, repository: { ...repository, removedAt: null } };
    } finally {
      if (!kept) await copies.discard(id);
    }
  }

  return {
    register,
    /* Security: Inspection reads only committed files in a temporary copy subject to registration checks. */
    async inspect(
      input: { path: string; branch: string | null; proposal?: PolicyProposal },
      signal?: AbortSignal,
    ) {
      if (
        (await store.run(storedWorkspaceModeSteps)) !== "local" ||
        !input.path.startsWith("/") ||
        Buffer.byteLength(input.path) > MAX_PATH_BYTES
      )
        return invalid("Choose a local Git folder.");
      const id: LocalRepositoryId = `local:${ulid(now())}`;
      try {
        const check = await copies.read(
          { id, path: resolve(input.path), branch: input.branch },
          signal,
        );
        if (!check.usable) return invalid(check.message);
        if (input.proposal && input.proposal.head !== check.head)
          return invalid("The branch changed. Inspect it again before generating a patch.");
        const folder = copies.path(id);
        const [config, checks] = await Promise.all([
          readMirrorRepositoryConfig(folder, createGitReader(), check.head),
          checkoutPolicyFiles(folder, check.head),
        ]);
        const diff = input.proposal
          ? previewPolicyPatch(input.proposal, {
              config: config.missing === true,
              checks: checks.ok && checks.absent,
            })
          : undefined;
        if (diff?.error) return invalid(diff.error);
        const policy = checks.ok && !checks.absent ? loadMemoryPolicy(checks.files) : null;
        const roles = (["implementer", "reviewer"] as const).flatMap((role) => {
          const value = config.agents?.[role];
          return value
            ? [{ role, agent: value.agent, model: value.model, provider: value.provider ?? null }]
            : [];
        });
        const agents = [...new Set(roles.map(({ agent }) => agent))];
        return {
          ok: true as const,
          branch: check.branch,
          head: check.head,
          config: config.missing ? "missing" : config.error ? "invalid" : "valid",
          checks: !checks.ok ? "invalid" : checks.absent ? "missing" : "valid",
          agents,
          roles,
          checkIds: policy?.ok && !policy.absent ? policy.policy.items.map((item) => item.id) : [],
          ...(diff?.patch ? { patch: diff.patch } : {}),
        };
      } finally {
        await copies.discard(id);
      }
    },
    async list(workspaceId: string) {
      return store.run(function* (q) {
        if ((yield* storedWorkspaceModeSteps(q)) !== "local") return null;
        return (yield* listLocalRepositoriesSteps(q, workspaceId)).map(({ id, name, branch }) => ({
          id,
          name,
          branch,
        }));
      });
    },
    browse: createFolderBrowser({ store, home: options.home, uid: options.uid }),
    access: createLocalAccess(copies),
    commits: createCopyCommits(copies),
    returned: createReturnedChanges(copies),
    ...createLocalAcceptance({ store, copies, now }),
    /* Security: Checks the folder again and brings its new commits into the copy. After the owner
     * removed the folder, Paws no longer opens it, and the copy it has goes on.
     */
    async refresh(repository: RepositoryId, signal?: AbortSignal): Promise<FolderCheck | null> {
      if (!isLocalRepository(repository)) return null;
      const folder = await store.run((q) => localRepositorySteps(q, repository));
      if (!folder || folder.removedAt !== null) return null;
      return copies.read(folder, signal);
    },
    // Invariant: The folder and Paws' copy both stay as they are, so its items keep their work.
    remove: (actor: Actor, id: RepositoryId): Promise<boolean> =>
      store.transaction((q) =>
        removeLocalRepositorySteps(q, {
          id,
          workspaceId: actor.workspaceId,
          actorId: actor.userId,
          now: now(),
        }),
      ),
  };
}
