import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = Bun.YAML.parse(
  readFileSync(".github/workflows/dashboard-screenshots.yml", "utf8"),
) as {
  jobs: { publish: { permissions: Record<string, string>; steps: { run: string }[] } };
};
const publish = workflow.jobs.publish;
const script = publish.steps.find((step) => step.run.includes("node --input-type"))!.run;

// Run the actual publisher without credentials or a network transport.
function run(files: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "paws-shots-"));
  try {
    mkdirSync(join(cwd, "shots/changed"), { recursive: true });
    for (const name of files)
      writeFileSync(join(cwd, "shots/changed", name), Buffer.from("89504e470d0a1a0a", "hex"));
    const mock = `
    let count=0;
    globalThis.fetch=async (url,init)=>{
      if(url==="https://api.github.com/repositories/23/pulls/42/artifacts/attachment-uploads"){
        console.log(JSON.parse(init.body).name);
        return Response.json({upload_token:"a+b"});
      }
      if(url.startsWith("https://uploads.github.com/user-attachments/assets?") &&
        new URL(url).searchParams.get("upload_token")==="a+b" && init.body.length===8)
        return Response.json({url:"https://github.com/user-attachments/assets/"+(++count)});
      if(init.method==="PUT" && url==="https://api.github.com/repos/org/repo/pulls/42/artifacts/Dashboard%20screenshots"){
        console.log(init.body);
        return Response.json({number:7});
      }
      throw new Error("Unexpected request");
    };`;
    const result = Bun.spawnSync(["bash", "-ec", script.replace("import {", mock + "\nimport {")], {
      cwd,
      env: {
        PATH: process.env.PATH,
        PR: "42",
        GITHUB_REPOSITORY_ID: "23",
        GITHUB_REPOSITORY: "org/repo",
        HEAD_SHA: "abc12345de",
        ARCHIVE: "https://example.org/archive",
      },
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    const output = result.stdout.toString().trim().split("\n");
    const artifact = JSON.parse(output.pop()!) as {
      body: string;
      commit_oid: string;
      type: string;
    };
    expect(artifact).toMatchObject({ type: "generic", commit_oid: "abc12345de" });
    expect(readFileSync(join(cwd, "comment.md"), "utf8")).toContain(
      "https://github.com/org/repo/pull/42/artifacts/7",
    );
    return { names: output, body: artifact.body };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("publish changed pairs and new screens without checking out or pushing code", () => {
  expect(publish.permissions).toEqual({ actions: "read", "pull-requests": "write" });
  const pair = "account-1440-light.png";
  const added = "new-1024-dark.png";
  const { names, body } = run([pair, "before-" + pair, added, "untrusted.md"]);
  expect(names).toEqual(["before-" + pair, pair, added]);
  expect(body).toContain(
    "#### account · 1440px · light\n\n| Before | After |\n| --- | --- |\n| ![Before](https://github.com/user-attachments/assets/1) | ![After](https://github.com/user-attachments/assets/2) |",
  );
  expect(body).toContain("| New screen | ![After]");
  expect(body).toContain("[Download all screenshots](https://example.org/archive)");
});
test("a clean comparison replaces any previous PR artifact", () => {
  expect(run([])).toMatchObject({ names: [], body: expect.stringContaining("No visual changes.") });
});
