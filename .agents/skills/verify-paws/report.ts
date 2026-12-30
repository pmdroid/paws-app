import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { XMLParser } from "fast-xml-parser";

type Status = "Pass" | "Fail" | "Skipped" | "Missing" | "Not run";

function testFiles(path: string) {
  const results = new Map<string, Status>();
  if (!existsSync(path)) return results;
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    isArray: (name) => name === "testsuite",
    processEntities: false,
  });
  for (const suite of parser.parse(readFileSync(path, "utf8")).testsuites.testsuite ?? []) {
    const status =
      Number(suite.failures) > 0 || Number(suite.errors) > 0
        ? "Fail"
        : Number(suite.skipped) > 0
          ? "Skipped"
          : Number(suite.tests) > 0
            ? "Pass"
            : "Missing";
    results.set(suite.file, summarize([results.get(suite.file) ?? "Pass", status]));
  }
  return results;
}

function summarize(checks: Status[]): Status {
  return checks.includes("Fail")
    ? "Fail"
    : checks.includes("Missing")
      ? "Missing"
      : checks.includes("Skipped")
        ? "Skipped"
        : "Pass";
}

function verifiedGuest(file: string) {
  try {
    const { accepted, review, kvm, clients } = JSON.parse(readFileSync(file, "utf8"));
    return (
      clients === "scripted" &&
      review?.sawFix === true &&
      !!accepted &&
      review.head === accepted &&
      !!kvm?.boot &&
      kvm.stopped === true &&
      kvm.diskRemoved === true &&
      kvm.runnerRevoked === true &&
      kvm.commands?.[1]?.type === "checks" &&
      kvm.commands[1].repository?.baseSha === accepted &&
      kvm.commands?.[2]?.type === "review" &&
      kvm.commands[2].repository?.baseSha === accepted
    );
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return false;
    throw error;
  }
}

export function report(
  directory: string,
  groups: { id: string; decision?: string | undefined; tests: string[]; proofs: string[] }[],
  revision: string,
  browser: Status = "Not run",
  guest: Status | "Workflow" = "Not run",
  scope: "core" | "workflow" = "workflow",
) {
  if (
    browser === "Pass" &&
    ["diff.png", "accepted.png", "accepted.json"].some(
      (file) => !existsSync(join(directory, "browser", file)),
    )
  )
    browser = "Fail";
  if (guest === "Pass" && !existsSync(join(directory, "guest.json"))) guest = "Fail";
  if (
    guest === "Workflow" &&
    (browser !== "Pass" || !verifiedGuest(join(directory, "browser/accepted.json")))
  )
    guest = "Fail";
  const tests = testFiles(join(directory, "tests.xml"));
  const date = new Date().toISOString();
  const lines =
    scope === "core"
      ? [
          "# Paws core verification",
          "",
          `Run at ${date} on ${revision}.`,
          "",
          "| ID | Paws decision | Focused tests | Source |",
          "| --- | --- | --- | --- |",
        ]
      : [
          "# Paws verification results",
          "",
          `Run at ${date} on ${revision}.`,
          "",
          "Each result covers the linked checks that ran. A family may require additional observations. Skipped means at least one focused case was skipped. Unlinked means this row has no check of that kind.",
          "",
          "| ID | Automated tests | Scripted E2E | Real agents | Real KVM | Browser evidence | Tracking | Last run |",
          "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ];
  const results = groups.map(({ id, tests: files, proofs, decision }) => {
    const checks = files.map((file) => ({ file, status: tests.get(file) ?? "Missing" }));
    const scripts = proofs.map((name) => {
      const path = join(directory, `proof-${name}.json`);
      if (!existsSync(path) || !existsSync(join(directory, `proof-${name}.md`)))
        return { name, status: "Missing" as const };
      let result;
      try {
        result = JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return { name, status: "Fail" as const };
      }
      const valid =
        result?.name === name &&
        result.passed === true &&
        Array.isArray(result.assertions) &&
        result.assertions.length > 0 &&
        result.assertions.every((entry: { passed: boolean }) => entry?.passed === true);
      return { name, status: valid ? ("Pass" as const) : ("Fail" as const) };
    });
    const automated = checks.length ? summarize(checks.map((check) => check.status)) : "Unlinked";
    const scripted = scripts.length ? summarize(scripts.map((check) => check.status)) : "Unlinked";
    if (scope === "core") {
      const links = files.map((file) =>
        /^[a-f0-9]{40}$/.test(revision)
          ? `[${file}](https://github.com/pmdroid/paws-app/blob/${revision}/${file})`
          : file,
      );
      lines.push(`| ${id} | ${decision} | ${automated} | ${links.join(", ")} |`);
      return { id, decision, automated, checks, scripts };
    }
    const screenshots = id === "F66" ? browser : "Not run";
    const kvm = id === "F57" ? guest : "Not run";
    const guestCheck =
      kvm === "Workflow"
        ? "[Workflow](browser/accepted.json)"
        : kvm === "Pass"
          ? "[Checkout only](guest.json)"
          : kvm;
    const tracker =
      (
        {
          F07: "PAS-4756",
          F47: "PAS-4766",
          F51: "PAS-4764",
          F52: "PAS-4729",
          F53: "PAS-4726",
          F54: "PAS-4735",
          F57: "PAS-4733",
          F67: "PAS-4798",
          F68: "PAS-4372",
          F69: "PAS-4371",
          F70: "PAS-4340",
          F71: "PAS-4342",
          F72: "PAS-4322",
          F73: "PAS-4324",
          F74: "PAS-4321",
          F75: "PAS-4343",
          F76: "PAS-4344",
          F77: "PAS-4285",
          F78: "PAS-4368",
          F79: "PAS-4369",
          F80: "PAS-4323",
          F81: "PAS-4284",
          F82: "PAS-4287",
          F83: "PAS-3291",
          F84: "PAS-4283",
          F85: "PAS-4286",
          F86: "PAS-4320",
          F87: "PAS-4301",
          F88: "PAS-4339",
          F89: "PAS-4357",
          F90: "PAS-4370",
        } as Record<string, string>
      )[id] ?? "PAS-4765";
    const evidence =
      screenshots === "Pass"
        ? "[Diff](browser/diff.png) and [accepted branch](browser/accepted.png)"
        : screenshots;
    const tracking = (id === "F89" ? [tracker, "PAS-4358", "PAS-3651"] : [tracker])
      .map((issue) => `[${issue}](https://linear.app/kyku/issue/${issue})`)
      .join(", ");
    const verified = date.slice(0, 10) + " " + revision;
    lines.push(
      `| ${id} | ${automated} | ${scripted} | Not run | ${guestCheck} | ${evidence} | ${tracking} | ${verified} |`,
    );
    return {
      id,
      automated,
      scripted,
      realAgents: "Not run",
      realKvm: kvm === "Pass" ? "Checkout only" : kvm,
      browser: screenshots,
      tracker,
      checks,
      scripts,
    };
  });
  const failures = new Set<string>();
  for (const row of results) {
    for (const check of row.checks)
      if (
        check.status === "Missing" ||
        check.status === "Fail" ||
        (scope === "core" && check.status === "Skipped")
      )
        failures.add(check.status + " " + check.file);
    for (const script of row.scripts)
      if (script.status !== "Pass") failures.add(script.status + " " + script.name);
  }
  if (guest === "Fail") failures.add("Failed KVM verification");
  if (browser === "Fail") failures.add("Failed browser journey");
  if (failures.size)
    lines.push("", "## Check details", "", ...Array.from(failures, (f) => "- " + f));
  writeFileSync(
    join(directory, "matrix-results.json"),
    JSON.stringify({ date, revision, scope, results }, null, 2) + "\n",
  );
  writeFileSync(join(directory, "matrix-results.md"), lines.join("\n") + "\n");
  return failures.size === 0;
}
