import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import {
  publishRunnerJob,
  readRunnerJob,
  readRunnerJobInputs,
  runnerRepositoryBundlePath,
  type RunnerJob,
} from "../src/runner-execution";

const root = mkdtempSync(join(tmpdir(), "paws-execution-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const id = "01K00000000000000000000000";
const nonRootLinux = process.platform === "linux" && process.getuid!() > 0 && process.getgid!() > 0;
const probe: RunnerJob = {
  executionId: id,
  command: {
    id: "cmd",
    runnerId: "runner",
    workspaceId: "ws",
    issuedAt: 1,
    expiresAt: 2,
    type: "probe",
    profile: { agent: "codex", model: null },
  },
};

function spool(name: string) {
  const path = join(root, name);
  mkdirSync(path, { mode: 0o750 });
  chmodSync(path, 0o750);
  return { root: path, runnerUid: process.getuid!(), agentGid: process.getgid!() };
}

describe("Linux execution spool", () => {
  test.skipIf(!nonRootLinux)(
    "publishes immutable sanitized jobs and retries the same publication",
    () => {
      const files = spool("happy");
      expect(publishRunnerJob(files, probe)).toEqual(probe);
      expect(readRunnerJob(files, id)).toEqual(probe);
      expect(publishRunnerJob(files, probe)).toEqual(probe);
      expect(() =>
        publishRunnerJob(files, { ...probe, command: { ...probe.command, id: "changed" } }),
      ).toThrow("already exists");
      expect(() =>
        publishRunnerJob(files, { ...probe, grant: "synthetic" } as RunnerJob),
      ).toThrow();
      expect(() =>
        publishRunnerJob(files, {
          ...probe,
          command: { ...probe.command, token: "synthetic" },
        } as unknown as RunnerJob),
      ).toThrow();
      expect(() => publishRunnerJob(files, { ...probe, executionId: "../../private" })).toThrow();
      expect(() => runnerRepositoryBundlePath(files, id)).toThrow("no repository");
    },
  );

  test.skipIf(!nonRootLinux)(
    "rejects unsafe roots, directories, symlinks and hardlinked input",
    () => {
      const files = spool("unsafe");
      publishRunnerJob(files, probe);
      const job = join(files.root, id, "job.json");
      chmodSync(job, 0o660);
      expect(() => readRunnerJob(files, id)).toThrow("Unsafe");
      chmodSync(job, 0o640);
      if (setgidAllowed()) {
        chmodSync(job, 0o2640);
        expect(() => readRunnerJob(files, id)).toThrow("Unsafe");
        chmodSync(job, 0o640);
        chmodSync(join(files.root, id), 0o2750);
        expect(() => readRunnerJob(files, id)).toThrow("Unsafe");
        chmodSync(join(files.root, id), 0o750);
        chmodSync(files.root, 0o2750);
      }
      expect(readRunnerJob(files, id)).toEqual(probe);
      linkSync(job, join(root, "hardlink"));
      expect(() => readRunnerJob(files, id)).toThrow("Unsafe");
      rmSync(join(root, "hardlink"));
      rmSync(job);
      writeFileSync(join(root, "replacement"), JSON.stringify(probe), { mode: 0o640 });
      symlinkSync(join(root, "replacement"), job);
      expect(() => readRunnerJob(files, id)).toThrow();
      rmSync(join(files.root, id), { recursive: true });
      symlinkSync(root, join(files.root, id));
      expect(() => readRunnerJob(files, id)).toThrow();
      chmodSync(files.root, 0o770);
      expect(() => readRunnerJob(files, id)).toThrow("Unsafe");
      const alias = join(root, "alias");
      symlinkSync(files.root, alias);
      expect(() => readRunnerJob({ ...files, root: alias }, id)).toThrow();
    },
  );

  test.skipIf(!nonRootLinux)(
    "repository work requires a private bundle and publishes a read-only copy",
    () => {
      const files = spool("repository");
      const source = join(root, "source.bundle");
      writeFileSync(source, "synthetic git bundle", { mode: 0o600 });
      const work: RunnerJob = {
        executionId: id,
        command: {
          ...probe.command,
          type: "run",
          runId: "run",
          itemId: "item",
          generation: 1,
          repository: { id: "owner/repo", baseSha: "a".repeat(40) },
          profile: { agent: "codex", model: null },
          prompt: "Run synthetic task",
        },
      };
      expect(() => publishRunnerJob(files, work)).toThrow("bundle");
      expect(() => publishRunnerJob(files, probe, { repositoryBundle: source })).toThrow("bundle");
      chmodSync(source, 0o666);
      expect(() => publishRunnerJob(files, work, { repositoryBundle: source })).toThrow("Unsafe");
      chmodSync(source, 0o600);
      const linkedParent = join(root, "linked-bundle-parent");
      symlinkSync(root, linkedParent);
      expect(() =>
        publishRunnerJob(files, work, {
          repositoryBundle: join(linkedParent, "source.bundle"),
        }),
      ).toThrow();
      expect(() =>
        publishRunnerJob(files, work, { repositoryBundle: `${root}/./source.bundle` }),
      ).toThrow();
      expect(() =>
        publishRunnerJob(files, work, { repositoryBundle: relative(process.cwd(), source) }),
      ).toThrow();
      const previousUmask = process.umask(0);
      try {
        publishRunnerJob(files, work, { repositoryBundle: source });
      } finally {
        process.umask(previousUmask);
      }
      const bundle = runnerRepositoryBundlePath(files, id);
      expect(readFileSync(bundle, "utf8")).toBe("synthetic git bundle");
      expect(statSync(bundle).mode & 0o7777).toBe(0o640);
      expect(publishRunnerJob(files, work, { repositoryBundle: source })).toEqual(work);
      writeFileSync(source, "source changed");
      expect(() => publishRunnerJob(files, work, { repositoryBundle: source })).toThrow(
        "different content",
      );
      expect(readFileSync(bundle, "utf8")).toBe("synthetic git bundle");
      chmodSync(bundle, 0o660);
      expect(() => readRunnerJob(files, id)).toThrow("Unsafe");
      chmodSync(bundle, 0o640);
      rmSync(bundle);
      expect(() => publishRunnerJob(files, work, { repositoryBundle: source })).toThrow();
      expect(JSON.parse(readFileSync(join(files.root, id, "job.json"), "utf8"))).toEqual(work);
      rmSync(join(files.root, id, "job.json"));
      expect(() => publishRunnerJob(files, work, { repositoryBundle: source })).toThrow();
    },
  );
  test.skipIf(!nonRootLinux)("stored attachments and prompts are read back only unchanged", () => {
    const files = spool("inputs");
    const bundle = join(root, "inputs.bundle");
    writeFileSync(bundle, "synthetic git bundle", { mode: 0o600 });
    const attachment = Buffer.from("Private attachment 日本語");
    const prompt = Buffer.from("Full prepared prompt");
    const describeBytes = (bytes: Buffer) => ({
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    const path = ".paws-linear-inputs/task/input.txt";
    const work: RunnerJob = {
      executionId: id,
      command: {
        ...probe.command,
        type: "run",
        runId: "run",
        itemId: "item",
        generation: 1,
        repository: { id: "owner/repo", baseSha: "a".repeat(40) },
        profile: { agent: "codex", model: null },
        prompt: "Run synthetic task",
        inputFiles: [{ id: 0, path, mimeType: "text/plain", ...describeBytes(attachment) }],
        promptContext: describeBytes(prompt),
      },
    };
    publishRunnerJob(files, work, {
      repositoryBundle: bundle,
      inputFiles: [attachment],
      promptContext: prompt,
    });
    const read = () => readRunnerJobInputs(files, id);
    expect(read().prompt).toBe(prompt.toString());
    expect(read().inputFiles[0]!.path).toBe(path);
    expect(Buffer.from(read().inputFiles[0]!.bytes).equals(attachment)).toBe(true);
    for (const [name, bytes] of [
      ["input-0.bytes", attachment],
      ["prompt.bytes", prompt],
    ] as const) {
      const stored = join(files.root, id, name);
      expect(statSync(stored).mode & 0o7777).toBe(0o640);
      chmodSync(stored, 0o660);
      expect(read).toThrow();
      chmodSync(stored, 0o640);
      writeFileSync(stored, Buffer.alloc(bytes.length, 120));
      expect(read).toThrow();
      rmSync(stored);
      symlinkSync("/etc/passwd", stored);
      expect(read).toThrow();
      rmSync(stored);
      writeFileSync(stored, bytes, { mode: 0o640 });
      chmodSync(stored, 0o640);
      read();
    }
  });
  test.skipIf(!nonRootLinux)(
    "refuses a retro job an older runner left in the spool and still serves other jobs",
    () => {
      const files = spool("retro");
      const old = "01J00000000000000000000009";
      publishRunnerJob(files, { ...probe, executionId: old });
      const path = join(files.root, old, "job.json");
      const command = { ...probe.command, type: "retro", capability: 1, retroId: "retro" };
      chmodSync(path, 0o600);
      writeFileSync(path, JSON.stringify({ executionId: old, command }));
      chmodSync(path, 0o640);
      expect(() => readRunnerJob(files, old)).toThrow("invalid_union");
      publishRunnerJob(files, probe);
      expect(readRunnerJob(files, id)).toEqual(probe);
    },
  );
});

function setgidAllowed(): boolean {
  const file = join(root, "setgid-probe");
  writeFileSync(file, "");
  try {
    chmodSync(file, 0o2640);
    return (statSync(file).mode & 0o2000) !== 0;
  } catch {
    return false;
  } finally {
    rmSync(file);
  }
}
