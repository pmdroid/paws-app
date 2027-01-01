import { expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  publishRunnerHelperRepository,
  publishRunnerJob,
  runnerHelperRepositories,
  type RunnerJob,
  type RunnerSpool,
} from "../src/runner-execution";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-snapshot-links-"));
  const source = join(root, "source");
  mkdirSync(source, { mode: 0o700 });
  mkdirSync(join(source, "nested"), { mode: 0o700 });
  writeFileSync(join(source, "nested", "schema.yaml"), "openapi: 3.1.0\n", { mode: 0o600 });
  const spoolRoot = join(root, "spool");
  mkdirSync(spoolRoot, { mode: 0o700 });
  chmodSync(spoolRoot, 0o700);
  const spool: RunnerSpool = {
    root: spoolRoot,
    runnerUid: process.getuid!(),
  };
  const job: RunnerJob = {
    executionId: "01K00000000000000000000000",
    command: {
      id: "command",
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: 1,
      expiresAt: 2,
      type: "run",
      runId: "run",
      itemId: "item",
      generation: 1,
      repository: { id: "acme/app", baseSha: "a".repeat(40) },
      addRepositories: true,
      profile: { agent: "claude", model: null },
      prompt: "Read the repository",
    },
  };
  const repositoryBundle = join(root, "repository.bundle");
  writeFileSync(repositoryBundle, "bundle", { mode: 0o600 });
  publishRunnerJob(spool, job, { repositoryBundle });
  const input = { repository: "fixture/repository", commit: "a".repeat(40), snapshot: source };
  return {
    root,
    source,
    spool,
    publish: () => publishRunnerHelperRepository(spool, job.executionId, input),
    published: () => runnerHelperRepositories(spool, job.executionId),
  };
}

const supported = process.platform === "linux" && process.getuid!() > 0 && process.getgid!() > 0;

test.skipIf(!supported)(
  "internal file, directory and chained links become immutable snapshot copies",
  () => {
    const f = fixture();
    try {
      symlinkSync("nested/schema.yaml", join(f.source, "openapi.yaml"));
      symlinkSync("openapi.yaml", join(f.source, "chain.yaml"));
      symlinkSync("nested", join(f.source, "directory"));
      const stored = f.publish();
      expect(f.publish()).toBe(stored);
      expect(f.published().map(({ path }) => path)).toEqual([stored]);
      for (const path of ["openapi.yaml", "chain.yaml", "directory/schema.yaml"]) {
        expect(readFileSync(join(stored, path), "utf8")).toBe("openapi: 3.1.0\n");
        expect(lstatSync(join(stored, path)).isSymbolicLink()).toBe(false);
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);

for (const target of ["/etc/passwd", "../source-neighbor/private", "missing", "."]) {
  test.skipIf(!supported)(
    `snapshot link ${target} is rejected without publishing partial input`,
    () => {
      const f = fixture();
      try {
        mkdirSync(join(f.root, "source-neighbor"));
        writeFileSync(join(f.root, "source-neighbor", "private"), "private");
        symlinkSync(target, join(f.source, "link"));
        expect(() => f.publish()).toThrow();
        expect(f.published()).toEqual([]);
      } finally {
        rmSync(f.root, { recursive: true, force: true });
      }
    },
  );
}

test.skipIf(!supported)("a link to an ancestor inside the snapshot cannot recurse", () => {
  const f = fixture();
  try {
    symlinkSync(".", join(f.source, "nested", "cycle"));
    expect(() => f.publish()).toThrow("directory cycle");
    expect(f.published()).toEqual([]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.skipIf(!supported).each<[string, (source: string) => void]>([
  ["Git metadata", (source) => mkdirSync(join(source, ".git"), { mode: 0o700 })],
  [
    "a hard link",
    (source) => linkSync(join(source, "nested", "schema.yaml"), join(source, "hard.yaml")),
  ],
  [
    "more than 512 MiB",
    (source) => {
      writeFileSync(join(source, "large"), "", { mode: 0o600 });
      truncateSync(join(source, "large"), 536_870_912);
    },
  ],
])("a snapshot with %s is rejected without publishing partial input", (_name, prepare) => {
  const f = fixture();
  try {
    prepare(f.source);
    expect(() => f.publish()).toThrow();
    expect(f.published()).toEqual([]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

function owner() {
  return `${process.getuid!()}:${process.getgid!()}`;
}

test.skipIf(!supported)(
  "a snapshot is published with private modes, whatever its files could be read by",
  () => {
    const f = fixture();
    try {
      chmodSync(f.source, 0o755);
      chmodSync(join(f.source, "nested"), 0o755);
      chmodSync(join(f.source, "nested", "schema.yaml"), 0o755);
      const stored = f.publish();
      expect(statSync(join(stored, "nested")).mode & 0o7777).toBe(0o700);
      expect(statSync(join(stored, "nested", "schema.yaml")).mode & 0o7777).toBe(0o600);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);

function setIdBitRefused(mode: number): boolean {
  if (!supported || (mode & 0o6000) === 0) return false;
  const probe = mkdtempSync(join(tmpdir(), "paws-snapshot-mode-"));
  try {
    chmodSync(probe, mode);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

for (const mode of [0o777, 0o770, 0o2750, 0o4750, 0o1750]) {
  test.skipIf(!supported || setIdBitRefused(mode))(
    `a source directory with mode ${mode.toString(8)} is rejected`,
    () => {
      const f = fixture();
      try {
        chmodSync(join(f.source, "nested"), mode);
        expect(() => f.publish()).toThrow(
          `Unsafe task repository directory: nested (${owner()} ${mode.toString(8)})`,
        );
      } finally {
        rmSync(f.root, { recursive: true, force: true });
      }
    },
  );
}

test.skipIf(!supported)("the repository root is named as . in the error", () => {
  const f = fixture();
  try {
    chmodSync(f.source, 0o777);
    expect(() => f.publish()).toThrow(`Unsafe task repository directory: . (${owner()} 777)`);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
