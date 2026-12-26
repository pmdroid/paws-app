import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/acp";
import type { GitCommitPolicy } from "../src/core";
import { createFakeRepositoryAccess } from "../src/git";
import { checkRunHistory, publishStoredBundle } from "../src/runner-bundles";
import type { GitRelay, RunnerDaemon } from "../src/runner-daemon";
import type {
  RunBundleChunk,
  RunBundleFinish,
  RunBundleReceiptSchema,
  RunPublication,
} from "../src/runner-protocol";

// Why: Names the repository in the address, so a fake Git can tell what is read.
export function directGitRelay(onClose?: (url: string) => void): GitRelay {
  return {
    async open(target) {
      const name = target.kind === "repository_command" ? "acme/web" : target.repository;
      const url = `https://github.com/${name}.git`;
      return { url, close: async () => onClose?.(url) };
    },
  };
}

type RunBundleReceipt = ReturnType<typeof RunBundleReceiptSchema.parse>;
type RunBundleOwner = Parameters<RunnerDaemon["bundlePublication"]>[0];
export type Settle = (
  finish: RunBundleFinish,
  bundle: Buffer,
  owner: RunBundleOwner,
) => RunPublication | Promise<RunPublication>;

// Why: Paws stores a bundle's chunks, seals it, and answers what came of its commits.
export function acceptedBundles(
  settle: Settle = ({ candidateSha }) => ({ state: "published", head: candidateSha }),
) {
  const chunks = new Map<string, Buffer>();
  const sealed = new Map<string, { finish: RunBundleFinish; bundle: Buffer }>();
  const keyOf = (owner: object, { kind, sequence }: { kind: string; sequence: number }) =>
    `${Object.values(owner)[0]}-${kind}-${sequence}`;
  return {
    gitRelay: directGitRelay(),
    async uploadBundle(owner: object, chunk: RunBundleChunk) {
      const key = keyOf(owner, chunk);
      const stored = chunks.get(key) ?? Buffer.alloc(0);
      const data = Buffer.from(chunk.data, "base64");
      const end = chunk.offset + data.length;
      if (end <= stored.length) return { offset: end, duplicate: true };
      chunks.set(key, Buffer.concat([stored.subarray(0, chunk.offset), data]));
      return { offset: end, duplicate: false };
    },
    async finishBundle(owner: object, finish: RunBundleFinish): Promise<RunBundleReceipt> {
      const id = keyOf(owner, finish);
      sealed.set(id, { finish, bundle: chunks.get(id) ?? Buffer.alloc(0) });
      const { sequence, sizeBytes, sha256, candidateSha } = finish;
      const receipt = { id, sequence, sizeBytes, sha256, candidateSha };
      if (finish.kind === "rebase") return { ...receipt, kind: finish.kind };
      return { ...receipt, kind: finish.kind, generation: finish.generation };
    },
    async bundlePublication(owner: RunBundleOwner, id: string): Promise<RunPublication> {
      const { finish, bundle } = sealed.get(id)!;
      return settle(finish, bundle, owner);
    },
  };
}

// Why: Does what Paws' publish job does with accepted commits, without its checks.
export async function landBundle(remote: string, bundle: Buffer, sha: string, ref: string) {
  const directory = mkdtempSync(join(tmpdir(), "paws-land-bundle-"));
  try {
    const path = join(directory, "candidate.bundle");
    writeFileSync(path, bundle);
    await git(["--git-dir", remote, "bundle", "unbundle", path]);
    await git(["--git-dir", remote, "update-ref", ref, sha]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Why: Paws only moves a branch forward, and tells the runner where it is otherwise.
export function publishingTo(remote: string, ref: string): Settle {
  return async ({ candidateSha }, bundle) => {
    const at = (args: string[]) => git(["--git-dir", remote, ...args]);
    const head = (await at(["for-each-ref", "--format=%(objectname)", ref])).trim();
    await landBundle(remote, bundle, candidateSha, `refs/paws/arriving/${candidateSha}`);
    if (head && (await at(["merge-base", head, candidateSha])).trim() !== head)
      return { state: "moved", head };
    await at(["update-ref", ref, candidateSha]);
    return { state: "published", head: candidateSha };
  };
}

// Why: The real checks and the real push of Paws, on commits that a run handed over.
export async function publishThroughPaws(input: {
  remote: string;
  branch: string;
  bases: [string, ...string[]];
  candidate: { bundle: Buffer; sha: string };
  policy?: GitCommitPolicy;
  privateFiles?: string[];
}): Promise<string> {
  const { remote, branch, bases, candidate, policy, privateFiles = [] } = input;
  const repository = "fixture/repository";
  const receipt = {
    ...{ id: "bundle", itemId: "item", runId: "run", commandId: "command", workspaceId: "ws" },
    ...{ kind: "candidate" as const, generation: 1, sequence: 1, keyId: "key", outcome: null },
    ...{ repository, baseSha: bases[0], candidateSha: candidate.sha, publication: null },
    ...{ sizeBytes: candidate.bundle.length, sha256: "0".repeat(64), createdAt: 0, readyAt: 0 },
    ...{ expectedHead: null, reservedAt: 0 },
  };
  const { head } = await publishStoredBundle(receipt, {
    bundles: {
      async *read() {
        yield candidate.bundle;
      },
    },
    ...{ access: createFakeRepositoryAccess({ [repository]: remote }), repository, ref: branch },
    allowed: { absent: true, heads: bases },
    beforePush: (unpacked) =>
      checkRunHistory(unpacked, { head: candidate.sha, bases, policy, privateFiles }),
  });
  return head;
}
