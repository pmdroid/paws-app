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
          step("Publish the review artifacts"),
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
        },
      },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    const read = (file: string) => readFileSync(join(cwd, file), "utf8");
    return {
      html: read("diff.html"),
      markdown: read("comment.md"),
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
