import { expect, test } from "bun:test";
import { createFakeGitReader } from "../closeout-spec";
import { createRepositoryVmReader, readMirrorRepositoryConfig } from "./read";

test("a VM requirements read says when its answer is there, once for each read", async () => {
  const answers: unknown[] = [];
  const done = Promise.withResolvers<void>();
  const read = createRepositoryVmReader(
    createFakeGitReader(),
    () => {},
    undefined,
    () => {
      answers.push(read("mirror"));
      done.resolve();
    },
  );
  expect(read("mirror")).toBeUndefined();
  expect(read("mirror")).toBeUndefined();
  await done.promise;
  expect(read("mirror")).toEqual({ packages: [] });
  expect(answers).toEqual([{ packages: [] }]);
});

test("a Git object that can't be read says nothing about the settings in it", async () => {
  const git = createFakeGitReader({ ".agents/paws.yaml": "version: 1" });
  const broken = {
    ...git,
    readBlob: async () => ({ ok: false as const, stderr: "fatal: loose object is corrupt" }),
    fill: async () => ({ ok: false as const, kind: "invalid" as const, stderr: "corrupt" }),
  };
  const file = await readMirrorRepositoryConfig("mirror", broken);
  expect(file).toMatchObject({ kind: "unavailable" });
  expect(file.mainRefused).toBeUndefined();
});
