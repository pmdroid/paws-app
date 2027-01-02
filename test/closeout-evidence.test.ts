import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import type { AnySchema, ValidateFunction } from "ajv/dist/2020";
import type { CommandRecord, ReviewRecord } from "../src/closeout-spec";
import { createEvidenceStore, evidenceRoot } from "../src/closeout-spec/evidence";

const BASE_A = "a".repeat(40);
const BASE_B = "b".repeat(40);
const HEAD = "c".repeat(40);
const HEX = "d".repeat(64);
const DIGEST = `sha256:${HEX}`;

const schemaUrl = new URL("../src/closeout-spec/schema/evidence.schema.json", import.meta.url);

describe("closeout evidence store", () => {
  test("round trip matches the reference layout and evidence.schema.json", async () => {
    const root = await mkdtemp(join(tmpdir(), "paws-evidence-"));
    try {
      const home = join(root, "home");
      const evidence = evidenceRoot({ owner: "pmdroid", repo: "paws-app", home });
      expect(evidence).toBe(join(home, "closeout", "pmdroid", "paws-app"));
      expect(() => evidenceRoot({ owner: "..", repo: "paws-app", home })).toThrow(/owner/);

      const store = createEvidenceStore({ root: evidence });
      expect(await store.load()).toEqual({ records: [] });

      const attempt = await store.nextAttempt({
        policyDigest: DIGEST,
        head: HEAD,
        itemId: "quality/typecheck",
      });
      expect(attempt).toBe(1);
      const log = "STDOUT\nok\nSTDERR\n";
      const artifact = await store.writeLog({
        policyDigest: DIGEST,
        head: HEAD,
        itemId: "quality/typecheck",
        attempt,
        body: log,
      });
      expect(artifact.path).toBe(`logs/${HEX}/${HEAD}/quality/typecheck/1.log`);
      expect(artifact.sha256).toBe(sha256(log));

      const record = command({
        itemId: "quality/typecheck",
        base: BASE_A,
        attempt,
        artifacts: [artifact],
      });
      await store.add(record);

      const file = join(evidence, "evidence", HEX, HEAD, "quality", "typecheck", "1.json");
      const logFile = join(evidence, "logs", HEX, HEAD, "quality", "typecheck", "1.log");
      expect(await readFile(logFile, "utf8")).toBe(log);
      const validate = compileEvidenceSchema();
      const onDisk: unknown = JSON.parse(await readFile(file, "utf8"));
      expect(validate(onDisk)).toBe(true);

      const loaded = await store.load();
      expect(loaded.invalid).toBeUndefined();
      expect(loaded.records).toEqual([record]);
      expect(validate(loaded.records[0])).toBe(true);
      expect(await readdir(join(evidence, "evidence", HEX, HEAD, "quality", "typecheck"))).toEqual([
        "1.json",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a schema-invalid file is invalid evidence and is not dropped quietly", async () => {
    const root = await mkdtemp(join(tmpdir(), "paws-evidence-"));
    try {
      const store = createEvidenceStore({ root });
      await store.add(command({ itemId: "typecheck", base: BASE_A, attempt: 1 }));
      await store.add(command({ itemId: "lint", base: BASE_A, attempt: 1 }));
      const corrupt = join(root, "evidence", HEX, HEAD, "typecheck", "1.json");
      await writeFile(corrupt, "{not json\n");

      const loaded = await store.load();
      expect(loaded.invalid?.path).toBe(`evidence/${HEX}/${HEAD}/typecheck/1.json`);
      expect(loaded.invalid?.message).toContain("invalid");
      expect(loaded.records.map((record) => record.itemId)).toEqual(["lint"]);
      expect(loaded.records.some((record) => record.itemId === "typecheck")).toBe(false);

      const extra = join(root, "evidence", HEX, HEAD, "lint", "1.json");
      const parsed = JSON.parse(await readFile(extra, "utf8")) as Record<string, unknown>;
      parsed.extra = true;
      await writeFile(extra, `${JSON.stringify(parsed)}\n`);
      const both = await store.load();
      expect(both.invalid).toBeDefined();
      expect(both.records).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a review saved with a part Paws no longer reads stays valid evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "paws-evidence-"));
    try {
      const store = createEvidenceStore({ root });
      const { specVersion, evaluator, policyDigest } = command({
        itemId: "review",
        base: BASE_A,
        attempt: 1,
      });
      const review: ReviewRecord = {
        specVersion,
        recordType: "review",
        itemId: "review",
        base: BASE_A,
        head: HEAD,
        policyDigest,
        attempt: 1,
        evaluator,
        producer: { session: "reviewer", model: "model-b", provider: "other" },
        findings: [],
        artifacts: [],
      };
      await store.add(review);
      const file = join(root, "evidence", HEX, HEAD, "review", "1.json");
      const saved = { ...review, issueMatch: { points: [] } };
      await writeFile(file, `${JSON.stringify(saved)}\n`);

      const loaded = await store.load();
      expect(loaded.invalid).toBeUndefined();
      expect(loaded.records).toMatchObject([review]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("attempts increment across bases and tasks and never overwrite", async () => {
    const root = await mkdtemp(join(tmpdir(), "paws-evidence-"));
    try {
      const store = createEvidenceStore({ root });
      const first = command({ itemId: "typecheck", base: BASE_A, task: "task-a", attempt: 1 });
      const second = command({ itemId: "typecheck", base: BASE_B, task: "task-b", attempt: 1 });
      await store.add(first);
      const file = join(root, "evidence", HEX, HEAD, "typecheck", "1.json");
      const before = await readFile(file, "utf8");

      await store.add(second);
      expect(await readFile(file, "utf8")).toBe(before);
      expect(JSON.parse(before)).toMatchObject({ base: BASE_A, task: "task-a", attempt: 1 });

      const nextFile = join(root, "evidence", HEX, HEAD, "typecheck", "2.json");
      const storedSecond = JSON.parse(await readFile(nextFile, "utf8")) as CommandRecord;
      expect(storedSecond.attempt).toBe(2);
      expect(storedSecond.base).toBe(BASE_B);
      expect(storedSecond.task).toBe("task-b");

      const loaded = await store.load();
      expect(loaded.invalid).toBeUndefined();
      expect(loaded.records.map((record) => record.attempt).sort()).toEqual([1, 2]);

      await expect(
        store.add(command({ itemId: "typecheck", base: BASE_A, task: "task-a", attempt: 1 })),
      ).rejects.toThrow(/duplicate evidence attempt 1/);
      expect(await readFile(file, "utf8")).toBe(before);
      expect((await readdir(join(root, "evidence", HEX, HEAD, "typecheck"))).sort()).toEqual([
        "1.json",
        "2.json",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("more than 16 artifacts is rejected before a record is written", async () => {
    const root = await mkdtemp(join(tmpdir(), "paws-evidence-"));
    try {
      const store = createEvidenceStore({ root });
      const artifacts = Array.from({ length: 17 }, (_, index) => ({
        path: `logs/extra-${index}.log`,
        sha256: "e".repeat(64),
      }));
      await expect(
        store.add(command({ itemId: "typecheck", base: BASE_A, attempt: 1, artifacts })),
      ).rejects.toThrow(/invalid|must NOT have more than 16/i);
      expect(await store.load()).toEqual({ records: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function compileEvidenceSchema(): ValidateFunction {
  const schema = JSON.parse(readSchema()) as AnySchema;
  return new Ajv2020({ allErrors: true, strict: true }).compile(schema);
}

function readSchema(): string {
  return readFileSync(schemaUrl, "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function command(input: {
  itemId: string;
  base: string;
  attempt: number;
  task?: string;
  exitCode?: number | null;
  artifacts?: CommandRecord["artifacts"];
}): CommandRecord {
  const record: CommandRecord = {
    specVersion: "0.1",
    recordType: "command",
    itemId: input.itemId,
    base: input.base,
    head: HEAD,
    policyDigest: DIGEST,
    attempt: input.attempt,
    evaluator: { name: "paws", version: "0.1" },
    producer: { name: "paws", version: "0.1" },
    exec: {
      argv: ["bun", "test"],
      exitCode: input.exitCode ?? 0,
      timedOut: false,
      dirty: false,
      headMoved: false,
      durationMs: 4,
      truncated: false,
    },
    artifacts: input.artifacts ?? [],
  };
  if (input.task !== undefined) record.task = input.task;
  return record;
}
