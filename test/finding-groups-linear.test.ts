import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as linear from "../src/linear";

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
  /(?<!\/api)\/(?:repos\/[^"'\n`]+\/(?:issues|projects)|rest\/api\/[^/"'`]+\/(?:issue(?:\/bulk)?|project)|issues|issue(?:\/bulk)?|project)\/?(?:[?"'`]|$)/g;
const post = /["'`]POST["'`]/i;
function creates(text: string) {
  if (creation.some((pattern) => pattern.test(text))) return true;
  for (const match of text.matchAll(endpoint)) {
    const start = Math.max(text.lastIndexOf(";", match.index - 1) + 1, match.index - 250);
    const end = text.indexOf(";", match.index);
    const request = text.slice(start, Math.min(end < 0 ? Infinity : end, match.index + 350));
    if (
      /["'`]\/api\/(?:review-findings|integrations\/hoot\/v1)\/issues/.test(request) ||
      /^\s*\+/.test(text.slice(match.index + match[0].length))
    )
      continue;
    if (post.test(request)) return true;
    const name = /\b(?:const|let|var)\s+(\w+)\s*=/.exec(request)?.[1];
    if (!name || end < 0) continue;
    for (const next of text.slice(end + 1).split(";")) {
      if (/\b(?:const|let|var)\s+(\w+)\s*=/.exec(next)?.[1] === name) break;
      if (post.test(next) && next.split(/\W+/).includes(name)) return true;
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
  "octokit.rest.issues.create({owner,repo,title})",
])("the boundary catches %s", (example) => expect(creates(example)).toBe(true));

test.each([
  'const path = root + "/issues"; await call(path, opts, "GET")',
  'const path = root + "/issues/3/comments"; await call(path, opts, "POST", body)',
  'const path = root + "/issues"; await call(path, opts, "GET"); await call(comments, opts, "POST", body)',
  'const path = root + "/issues/" + n; await call(path + "/labels", opts, "POST", body)',
  'fetch("/api/issues", {method:"POST"})',
  'call(root + "/issues/3/comments", opts, "POST", body)',
  'fetch("/repos/a/b/issues", {method:"GET"})',
  'jira.request("/rest/api/3/issue/EX-7/transitions", {method:"POST"})',
])("existing issue operations remain available through %s", (text) =>
  expect(creates(text)).toBe(false),
);

test("Paws and its packages cannot create tracker issues or projects", () => {
  const offenders: string[] = [];
  const glob = new Bun.Glob("{src,packages}/**/*.{js,ts,tsx,jsx,mjs,cjs,mts,cts,graphql,gql}");
  for (const file of glob.scanSync({ cwd: process.cwd() })) {
    if (/\/(?:node_modules|dist)\//.test(file)) continue;
    if (creates(readFileSync(file, "utf8"))) offenders.push(file);
  }
  expect(offenders.sort()).toEqual([]);
});
