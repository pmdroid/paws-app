import type { GitRelay } from "../src/runner-daemon";
import type { RunBundleChunk, RunBundleRunFinish } from "../src/runner-protocol";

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

export function acceptedBundles() {
  return {
    gitRelay: directGitRelay(),
    async uploadBundle(_runId: string, chunk: RunBundleChunk) {
      return { offset: chunk.offset + Buffer.from(chunk.data, "base64").length, duplicate: false };
    },
    async finishBundle(_runId: string, finish: RunBundleRunFinish) {
      const { generation, kind, sequence, sizeBytes, sha256, candidateSha } = finish;
      return { id: "bundle", generation, kind, sequence, sizeBytes, sha256, candidateSha };
    },
  };
}
