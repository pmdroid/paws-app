import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = Bun.YAML.parse(
  readFileSync(".github/workflows/dashboard-screenshots.yml", "utf8"),
) as {
  jobs: { publish: { steps: { name: string; run: string }[] } };
};
function step(name: string) {
  return workflow.jobs.publish.steps.find((s) => s.name === name)!.run;
}

function render(files: string[], state = "open headsha basesha") {
  const cwd = mkdtempSync(join(tmpdir(), "paws-shots-"));
  try {
    mkdirSync(join(cwd, "changed"));
    for (const file of files) writeFileSync(join(cwd, "changed", file), "fixture");
    const result = Bun.spawnSync(
      [
        "bash",
        "-ec",
        [
          'gh() { if [[ "$*" == *" --jq "* && "$*" != *" --method "* ]]; then echo "$STATE"; else echo "$*" >> calls; echo 7; fi; }',
          step("Build the screenshot Markdown"),
          step("Build the interactive visual diff"),
          "cp comment.md artifact.md",
          step("Publish the review artifacts"),
          step("Comment on the pull request"),
        ].join("\n"),
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          STATE: state,
          PR: "42",
          HEAD_SHA: "headsha",
          BASE_SHA: "basesha",
          GITHUB_ENV: "env",
          GITHUB_REPOSITORY: "org/repo",
          GITHUB_SERVER_URL: "https://github.com",
          STORED: "saved",
          DIFF_URL: "https://github.com/org/repo/pull/42/artifacts/7",
        },
      },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    const read = (file: string) => readFileSync(join(cwd, file), "utf8");
    return {
      html: read("diff.html"),
      markdown: read("artifact.md"),
      comment: read("comment.md"),
      published: Bun.file(join(cwd, "calls")).size ? read("calls") : "",
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("screenshots keep the inline Markdown and publish a self-contained visual diff", () => {
  const pair = "account-1440-light.png";
  const { html, markdown, published } = render([pair, "before-" + pair, "new-1024-dark.png"]);
  expect(markdown).toContain("[Every page](https://github.com/org/repo/tree/saved/pr-42/all)");
  expect(markdown).toContain("| Before | After |\n| --- | --- |\n| ![before]");
  expect(html).toContain('type="range"');
  expect(html.match(/data:image\/png;base64,/g)).toHaveLength(3);
  expect(html).toContain('"before":null');
  expect(published).toContain(
    "artifacts/Dashboard%20screenshots -f type=generic -f commit_oid=headsha -F body=@comment.md",
  );
  expect(published).toContain(
    "artifacts/Visual%20Diff -f type=embedded_html -f commit_oid=headsha -F body=@diff.html",
  );
});

test("a large dashboard change keeps the complete artifact and links it from a short comment", () => {
  const { markdown, comment } = render(
    Array.from({ length: 100 }, (_, index) =>
      ["1440-light", "1440-dark", "1024-light", "1024-dark"].flatMap((size) => {
        const file = `workspace-page-${index}-${size}.png`;
        return [file, "before-" + file];
      }),
    ).flat(),
  );
  expect(markdown.length).toBeGreaterThan(65536);
  expect(markdown).toContain("workspace-page-99-1440-light.png");
  expect(comment.length).toBeLessThan(65536);
  expect(comment).toStartWith("<!-- dashboard-screenshots -->");
  expect(comment).toContain("[Open interactive visual diff]");
  expect(comment).toContain(
    "[All changed images](https://github.com/org/repo/tree/saved/pr-42/changed)",
  );
});

test("a clean comparison replaces stale pictures", () => {
  const { html, markdown } = render([]);
  expect(html).toContain("No visual changes.");
  expect(markdown).toContain("No page looks different.");
});

test.each(["closed headsha basesha", "open newhead basesha", "open headsha newbase"])(
  "skip publishing after %s",
  (state) => {
    expect(render([], state).published).toBe("");
  },
);
