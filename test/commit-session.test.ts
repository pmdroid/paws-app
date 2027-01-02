import { expect, test } from "bun:test";
import { parseRepositoryConfig } from "../src/repository-config";
import { commitSession } from "../src/workspace";

const ITEM = "01KDEXAMPLE0000000000000";

test("a commit names its work by id unless the repository turns the line off", async () => {
  const session = (yaml: string) => commitSession(ITEM, async () => parseRepositoryConfig(yaml));
  expect(await session("version: 1")).toEqual({ session: ITEM });
  expect(await session("version: 1\ncommits: {}")).toEqual({ session: ITEM });
  expect(await session("version: 1\ncommits:\n  session_line: true")).toEqual({ session: ITEM });
  expect(await session("version: 1\ncommits:\n  session_line: false")).toEqual({});
});

test("a repository file that can't be read keeps the line", async () => {
  const read = commitSession(ITEM, () => Promise.reject(new Error("mirror is gone")));
  expect(await read).toEqual({ session: ITEM });
});

test("the file refuses a session line that isn't on or off", () => {
  for (const value of ["link", "id", "1"])
    expect(parseRepositoryConfig(`version: 1\ncommits:\n  session_line: ${value}`).error).toContain(
      "/commits/session_line",
    );
  expect(parseRepositoryConfig("version: 1\ncommits:\n  other: true").error).toBeTruthy();
});
