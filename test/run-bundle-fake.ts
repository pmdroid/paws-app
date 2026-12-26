import type { RunBundleChunk, RunBundleRunFinish } from "../src/runner-protocol";

export function acceptedBundles() {
  return {
    async uploadBundle(_runId: string, chunk: RunBundleChunk) {
      return { offset: chunk.offset + Buffer.from(chunk.data, "base64").length, duplicate: false };
    },
    async finishBundle(_runId: string, finish: RunBundleRunFinish) {
      const { generation, kind, sequence, sizeBytes, sha256, candidateSha } = finish;
      return { id: "bundle", generation, kind, sequence, sizeBytes, sha256, candidateSha };
    },
  };
}
