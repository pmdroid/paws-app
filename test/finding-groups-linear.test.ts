import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as linear from "../packages/plugin-linear/src/linear";

test.each([
  "createFindingIssueAdapter",
  "createFakeFindingIssueAdapter",
  "createLinearFindingIssueMethods",
])("grouping cannot use %s to read private titles, post comments or file issues", (method) => {
  expect(linear).not.toHaveProperty(method);
});

const creation = [
  /\b(?:issueCreate|projectCreate|createIssue|createProject(?:V2)?)\s*\(/,
  /\b(?:issues|projects)\.create\s*\(/,
  /\b(?:POST\s+|post\s*\(\s*["'`])[^"'\n`]*\/(?:issues|projects|rest\/api\/[^/"'`]+\/(?:issue(?:\/bulk)?|project))\/?(?:[?"'`]|$)/i,
];
const endpoint =
  /(?<!\/api)\/(?:repos\/[^"'\n`]+\/(?:issues|projects)|rest\/api\/[^/"'`]+\/(?:issue(?:\/bulk)?|project)|issues|issue(?:\/bulk)?|project)\/?(?:[?"'`]|$)(?!\s*\+)/;
const post = /["'`]POST["'`]|\.post\s*\(/i;
function creates(text: string) {
  if (creation.some((pattern) => pattern.test(text))) return true;
  if (!post.test(text) || !endpoint.test(text)) return false;
  const paths = new Set<string>();
  const methods = new Set<string>();
  for (const statement of text.split(";")) {
    const name = /\b(?:const|let|var)\s+(\w+)\s*(?::[^=;]+)?=/.exec(statement)?.[1];
    const args = Array.from(statement.matchAll(/[(,]\s*(\w+)\s*(?=[,)])/g), (match) => match[1]!);
    const target =
      !/["'`]\/api\/(?:review-findings|integrations\/hoot\/v1)\/issues/.test(statement) &&
      endpoint.test(statement);
    const write = post.test(statement);
    if (
      (target || args.some((arg) => paths.has(arg))) &&
      (write || args.some((arg) => methods.has(arg)))
    )
      return true;
    if (name) {
      if (target) paths.add(name);
      else paths.delete(name);
      if (write) methods.add(name);
      else methods.delete(name);
    }
  }
  return false;
}

test.each([
  "mutation { issueCreate(input:$input) { success } }",
  "projectCreate (input: project)",
  "mutation { createIssue(input:$input) { issue { id } } }",
  "mutation { createProjectV2(input:$input) { projectV2 { id } } }",
  'jira.request("POST", "/issue", body)',
  'jira.request("POST", "/issue/bulk", body)',
  'jira.request("POST", "/project", body)',
  'jira.request("/rest/api/3/issue", { method: "POST" })',
  'fetch(`${base}/rest/api/2/issue/bulk`, {method:"POST"})',
  'call(root + "/issues", opts, "POST", data)',
  'octokit.request("POST /repos/{owner}/{repo}/issues", data)',
  'const path = root + "/issues"; await call(path, opts, "POST", body)',
  'const path = "/rest/api/3/issue"; await jira.request(path, {method: "POST", body})',
  'const path: string = "/rest/api/3/issue"; await jira.request(path, {method:"POST", body})',
  'const opts = {method:"POST" as const, body}; await jira.request("/rest/api/3/issue", opts)',
  'const opts = {method:"POST"}; const path = "/rest/api/3/issue"; await jira.request(path, opts)',
  "octokit.rest.issues.create({owner,repo,title})",
])("the boundary catches %s", (example) => expect(creates(example)).toBe(true));

test.each([
  'const path = root + "/issues"; await call(path, opts, "GET")',
  'const path = root + "/issues/3/comments"; await call(path, opts, "POST", body)',
  'const path = root + "/issues"; await call(path, opts, "GET"); await call(comments, opts, "POST", body)',
  'const path = root + "/issues/" + n; await call(path + "/labels", opts, "POST", body)',
  'const path = root + "/issues"; await call(path + "/" + n + "/comments", opts, "POST", body)',
  'fetch("/api/issues", {method:"POST"})',
  'call(root + "/issues/3/comments", opts, "POST", body)',
  'fetch("/repos/a/b/issues", {method:"GET"})',
  'jira.request("/rest/api/3/issue/EX-7/transitions", {method:"POST"})',
])("existing issue operations remain available through %s", (text) =>
  expect(creates(text)).toBe(false),
);

/* Invariant: These three make an issue when Paws asks for one through `create`, and Paws counts and stores each request first (src/extensions/issues.ts). Nothing else may, and nothing makes a project. */
const CREATORS = [
  "packages/plugin-github-issues/src/plugin.ts",
  "packages/plugin-jira/src/new-issue.ts",
  "packages/plugin-linear/src/linear/new-issue.ts",
];
test("only a tracker's own package creates issues, and nothing creates projects", () => {
  const offenders: string[] = [];
  const glob = new Bun.Glob("{src,packages}/**/*.{js,ts,tsx,jsx,mjs,cjs,mts,cts,graphql,gql}");
  for (const file of glob.scanSync({ cwd: process.cwd() })) {
    if (/\/(?:node_modules|dist)\//.test(file)) continue;
    // Why: An extension asks Paws this way, and never the tracker.
    const text = readFileSync(file, "utf8").replaceAll("paws.issues.create(", "");
    if (creates(text)) offenders.push(file);
  }
  expect(offenders.sort()).toEqual(CREATORS);
  for (const file of CREATORS)
    expect(readFileSync(file, "utf8")).not.toMatch(
      /projectCreate|createProject|projects\.create|["'`][^"'`\n]*\/projects?["'`]/,
    );
});
