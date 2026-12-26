import { expect, test } from "bun:test";
import { parseCodeowners, pathOwners } from "./codeowners";

test("CODEOWNERS matching follows GitHub's last-match-wins rule and ignores teams", () => {
  const rules = parseCodeowners("# owners\n*.md @owner\ndocs/* @owner\n/docs/x.md @other\n");
  expect(pathOwners(rules, "readme.md")).toContain("@owner");
  expect(pathOwners(rules, "docs/x.md")).not.toContain("@owner");
  expect(pathOwners(rules, "docs/deep/y.ts")).not.toContain("@owner");
  expect(pathOwners(parseCodeowners("** @org/owner"), "a")).not.toContain("@owner");
});
