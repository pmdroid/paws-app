import { expect, test } from "bun:test";

test("issue VM network rules deny private destinations, follow host changes and ship with the runner", async () => {
  const child = Bun.spawn(
    [
      "python3",
      "-I",
      "-B",
      new URL("local/issue-vm-network-test.py", import.meta.url).pathname,
      new URL("../deploy/linux", import.meta.url).pathname,
    ],
    { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stdout + stderr).not.toContain("skipped");
  expect(stderr).toMatch(/Ran 14 tests[\s\S]*\nOK\n?$/);
  expect(code).toBe(0);
});
