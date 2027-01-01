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
  expect(read("mirror")).toEqual({ packages: [] });
  expect(answers).toEqual([{ packages: [] }]);
});
