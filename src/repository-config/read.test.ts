import { expect, test } from "bun:test";
import { createFakeGitReader } from "../closeout-spec";
import { createRepositoryVmReader } from "./read";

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
  expect(read("mirror")).toEqual({ packages: [], missing: true });
  expect(answers).toEqual([{ packages: [], missing: true }]);
});

const settled = async (git: ReturnType<typeof createFakeGitReader>, timeoutMs?: number) => {
  const done = Promise.withResolvers<void>();
  const read = createRepositoryVmReader(
    git,
    () => {},
    timeoutMs,
    () => done.resolve(),
  );
  read("mirror");
  await done.promise;
  return read("mirror");
};

test("a VM requirements read that fails, is slow or finds an invalid file says so", async () => {
  const failing = createFakeGitReader();
  failing.fetchOriginMain = () => Promise.reject(new Error("fake git failure"));
  expect(await settled(failing)).toEqual({
    packages: [],
    error: "`.agents/paws.yaml` could not be read",
  });

  const slow = createFakeGitReader();
  slow.fetchOriginMain = () => new Promise<never>(() => {});
  expect(await settled(slow, 1)).toEqual({
    packages: [],
    error: "`.agents/paws.yaml` could not be read in time",
  });

  const invalid = createFakeGitReader();
  invalid.put(".agents/paws.yaml", "version: 1\nvm:\n  providers: []\n");
  expect(await settled(invalid)).toEqual({
    packages: [],
    error: "`.agents/paws.yaml` is invalid: /vm/providers must NOT have fewer than 1 items",
  });
});
