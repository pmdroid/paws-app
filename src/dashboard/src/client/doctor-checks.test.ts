import { expect, test } from "bun:test";
import { renderDoctorChecks } from "./doctor-checks";

const CHECKS = [
  { name: "git", ok: true, detail: "/usr/bin/git" },
  { name: "linear", ok: false, detail: "not connected", fix: "Open Paws and connect Linear." },
  { name: "database", ok: true, detail: "held", note: true },
];

test("the integrations page lists each check with its fix", () => {
  const html = renderDoctorChecks(CHECKS);
  expect(html).toContain('data-doctor-check="git"');
  expect(html).toContain('<span class="pill ok">OK</span><b>git</b>');
  expect(html).toContain('<span class="pill err">Missing</span><b>linear</b>');
  expect(html).toContain("Open Paws and connect Linear.");
  expect(html).toContain('<span class="pill warn">Note</span><b>database</b>');
  expect(renderDoctorChecks(null, "Workspace admin required.")).toContain(
    'role="alert">Workspace admin required.',
  );
});

test("failed checks stay open with Check again and passing checks collapse behind a count", () => {
  const html = renderDoctorChecks(CHECKS);
  const passing = html.slice(html.indexOf("<details data-doctor-passing>"));
  expect(html.indexOf('data-doctor-check="linear"')).toBeLessThan(html.indexOf("<details"));
  expect(html).toContain("data-doctor-refresh>Check again</button>");
  expect(passing).toContain("<summary>2 checks pass, 1 with a note</summary>");
  expect(passing).toContain('data-doctor-check="git"');
  expect(passing).toContain('data-doctor-check="database"');
  expect(renderDoctorChecks([CHECKS[0]!, CHECKS[2]!])).toContain(
    "<summary>All 2 checks pass, 1 with a note</summary>",
  );
  expect(renderDoctorChecks([CHECKS[1]!])).not.toContain("<details");
});
