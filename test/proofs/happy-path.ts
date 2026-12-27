import { widgetAgent } from "./fixtures/widget-agent";
import { getItemCandidate, latestMergeJobSummarySteps, listWorkItemsByStates } from "../../src/db";
import { ACME, type Proof } from "./harness";

const template = "## Summary\n\n<!-- Describe this change -->\n\n- [ ] Verified";

export default {
  covers: [
    "scripts/run-proof.ts",
    "scripts/verify-proof.ts",
    "test/proofs/harness.ts",
    "src/loop/**",
    "src/merge/**",
    "src/closeout/**",
    "src/git/**",
    "packages/plugin-github/src/github/**",
    "src/linear/**",
    "packages/plugin-linear/src/linear/**",
    "src/scheduler/**",
    "src/runner-backend/**",
    "src/db/items.ts",
    "src/db/commands.ts",
  ],
  summary:
    "A delegated issue is implemented, passes Closeout, gets a pull request, merges into main and is marked done in Linear.",
  files: { ".github/pull_request_template.md": template },
  policy: `specVersion: "0.1"
items:
  - { id: test, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 10 }
  - { id: docs, kind: command, gate: beforePR, paths: ["docs/**"], exec: ["false"], timeoutSeconds: 10 }
`,
  agent: widgetAgent,
  async run(proof) {
    await proof.delegate();
    const merged = await proof.waitFor(
      "the item is merged",
      async () =>
        ["merged", "failed", "manual", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    await proof.waitFor("queued Linear activity is delivered", () => false, 1_000);
    const turns = proof.launches.filter((launch) => launch.purpose === "implement");
    proof.expect("the implement turn ran once", turns.length === 1, {
      purposes: proof.launches.map((launch) => launch.purpose),
    });
    const prompt = turns[0]?.prompt ?? "";
    proof.expect(
      "the implementer receives the repository's pull request template",
      prompt.includes("## Pull request description") &&
        prompt.includes("Write the `open_pull_request` body in this repository's template.") &&
        prompt.includes(template),
      { hasTemplate: prompt.includes(template) },
    );
    const branch = await proof.itemBranch();
    const pulls = proof.github.calls.filter(
      (call) => call.method === "POST" && call.path.endsWith("/pulls"),
    );
    const opened = proof.github.opened;
    proof.expect(
      "a pull request was opened for the item's branch against main",
      pulls.length === 1 &&
        pulls[0]!.outcome === "201" &&
        opened.length === 1 &&
        opened[0]!.head === branch &&
        opened[0]!.base === "main",
      { pulls, opened, branch },
    );
    const transitions = await proof.transitions();
    proof.expect(
      "Closeout accepted the head",
      transitions.some((row) => row.event === "closeout_accepted"),
      transitions,
    );
    const merges = proof.github.calls.filter(
      (call) => call.method === "PUT" && call.path.endsWith("/pulls/1/merge"),
    );
    const files = await proof.originMainFiles();
    proof.expect(
      "the merge request was made, and origin main contains widgets.txt",
      merges.length === 1 && merges[0]!.outcome === "200" && files.includes("widgets.txt"),
      { merges, files },
    );
    proof.expect(
      "the item is merged, not failed",
      merged && (await proof.itemState()) === "merged",
      await proof.itemState(),
    );
    const [item] = await listWorkItemsByStates(proof.store, ["merged"]);
    const summary = item && (await proof.store.run((q) => latestMergeJobSummarySteps(q, item.id)));
    const body = opened[0]?.body ?? "";
    proof.expect(
      "the pull request collapses passed and skipped checks and the stored summary stays plain text",
      body.includes("**Closeout: accepted**") &&
        body.includes("<details><summary>1 checks passed</summary>") &&
        body.includes("<details><summary>1 skipped</summary>\n\n- No changed path matches: docs") &&
        summary?.startsWith("Closeout: accepted") === true,
      { body, summary },
    );
    const candidate = item && (await getItemCandidate(proof.store, item.id));
    proof.expect(
      "the merged item has a recorded candidate in the current layout",
      Boolean(candidate?.sha),
      candidate,
    );
    const final = proof.linear.progress.at(-1);
    proof.expect(
      "the Linear issue moved to its completed state, and the session got a final activity",
      proof.linear.issueStateTypes.get(ACME.issueId) === "completed" &&
        final?.kind === "response" &&
        final.body.startsWith("Merged #1"),
      { issue: proof.linear.issueStateTypes.get(ACME.issueId), final },
    );
    const held = await proof.heldWork();
    proof.expect(
      "no run is left active and no slot is held",
      held.activeRuns === 0 && held.reservations === 0 && held.runningJobs === 0,
      held,
    );
  },
} satisfies Proof;
