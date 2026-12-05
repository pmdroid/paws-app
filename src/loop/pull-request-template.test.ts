import { afterEach, expect, test } from "bun:test";
import { createFakeGitReader, useGitReader } from "../closeout-spec";
import { withPullRequestTemplate } from "./pull-request-template";

const prompt = "Implement ACME-7: Count widgets.\n\nWork only in this repository.";
const template = "## Summary\n\n<!-- Explain the change -->\n\n- [ ] Verified";

afterEach(() => useGitReader(null));

async function buildPrompt(
  files: Record<string, string>,
  branchFiles: Record<string, string> = {},
) {
  const main = createFakeGitReader(files);
  const branch = createFakeGitReader(branchFiles, "b".repeat(40));
  useGitReader({
    ...main,
    mainCommit: () => main.commit,
    listBlobs: (repo, commit, prefix) =>
      (commit === branch.commit ? branch : main).listBlobs(repo, commit, prefix),
  });
  const lines: string[] = [];
  const result = await withPullRequestTemplate(prompt, "mirror", null, (line) => lines.push(line));
  return { result, lines, branchCalls: branch.calls };
}

test("the first template on main supplies the pull request instructions and text", async () => {
  const { result } = await buildPrompt({
    ".GitHub/PULL_REQUEST_TEMPLATE.MD": template,
    "pull_request_template.md": "Root template",
    "docs/pull_request_template.md": "Docs template",
  });
  expect(result).toBe(
    `${prompt}\n\n## Pull request description\n\nWrite the \`open_pull_request\` body in this repository's template. Keep its headings and checklist items in order, fill every section, and remove the template's HTML comments.\n\n${template}`,
  );
});

test("the docs template is used when the higher-priority files are absent", async () => {
  const { result } = await buildPrompt({ "docs/pull_request_template.md": template });
  expect(result).toEndWith(template);
});

test("a template only on the branch does not affect the prompt", async () => {
  const { result, branchCalls } = await buildPrompt(
    {},
    { ".github/pull_request_template.md": template },
  );
  expect(result).toBe(prompt);
  expect(branchCalls).toEqual([]);
});

test("a 9 KiB template is skipped once, without falling back to another template", async () => {
  const { result, lines } = await buildPrompt({
    ".github/pull_request_template.md": "é".repeat(4608),
    "pull_request_template.md": template,
  });
  expect(result).toBe(prompt);
  expect(lines).toEqual([
    "pull request template skipped: .github/pull_request_template.md exceeds 8192 bytes",
  ]);
});

test("no template leaves the original prompt intact", async () => {
  expect((await buildPrompt({})).result).toBe(prompt);
  expect((await buildPrompt({ ".github/PULL_REQUEST_TEMPLATE/bug.md": template })).result).toBe(
    prompt,
  );
});
