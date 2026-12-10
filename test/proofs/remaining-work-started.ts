import { eq } from "drizzle-orm";
import { followUpSessionOwner } from "../../src/linear";
import { getLinearSession, listWorkItems } from "../../src/db";
import { join } from "node:path";
import { ACME, type Proof } from "./harness";

const commit = (cwd: string, args: string[]) => ({
  type: "terminal" as const,
  command: "git",
  args,
  cwd,
});

const part = (unit: string) => ({
  title: `Count widgets per ${unit}`,
  problem: `The widget count per ${unit} is missing.`,
  evidence: "widgets.txt only contains the shelf count.",
  change: [`decided: Write the count to ${unit}s.txt.`],
  hardCases: `Write zero when a ${unit} is empty.`,
  acceptance: [`An empty ${unit} has a count of zero.`],
  leaveAlone: "The shelf count.",
  sizeBudget: 100,
});

const report = (second: Partial<ReturnType<typeof part>>) => ({
  type: "host_tool" as const,
  name: "open_pull_request",
  arguments: {
    title: "Count widgets per shelf, part 1",
    body: "Writes the shelf count to widgets.txt.",
    remaining: [part("aisle"), second],
  },
});

export default {
  covers: [
    "src/acp/ask-team*.ts",
    "src/core/remaining.ts",
    "src/loop/dispatch.ts",
    "src/linear/**",
    "src/db/items.ts",
  ],
  summary:
    "A merged pull request that leaves two parts for later files both as sub-issues and starts a Linear session on each, once.",
  agent: (input) =>
    input.purpose === "implement"
      ? [
          { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" },
          commit(input.worktree, ["add", "widgets.txt"]),
          commit(input.worktree, ["commit", "-q", "-m", "Count widgets per shelf"]),
          report({ ...part("store"), change: undefined }),
          report(part("store")),
        ]
      : [],
  async run(proof) {
    await proof.delegate();
    await proof.waitFor(
      "both tool calls return",
      () => proof.toolResults(proof.launches[0]!).length === 2,
    );
    const [invalid, corrected] = proof.toolResults(proof.launches[0]!);
    proof.expect(
      "the first call names the missing change in part 2 and the correction succeeds in the same turn",
      invalid?.ok === false &&
        invalid.error?.includes("Sub-issue 2: change") === true &&
        corrected?.ok === true,
      { invalid, corrected },
    );
    if (!corrected?.ok) return;
    const sessions = proof.linear.issueSessions;
    await proof.waitFor("both sub-issues are started", async () => sessions.length >= 2, 150_000);
    await proof.waitFor("queued Linear activity is delivered", () => false, 1_000);
    const filed = proof.linear.subIssues.get(ACME.issueId) ?? [];
    const [parent] = await listWorkItems(proof.store);
    await proof.store.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ delegatedBy: "acme-user" })
          .where(eq(q.t.workItem.id, parent!.id)),
      ),
    );
    const session = await getLinearSession(proof.store, parent!.sessionKey!);
    for (const child of filed) {
      proof.linear.briefParents.set(child.id, ACME.issueId);
      proof.linear.briefCreators.set(child.id, "app");
      const actor = await followUpSessionOwner(
        proof.store,
        proof.linear,
        child.id,
        session!.organizationId!,
        "app",
      );
      proof.expect(
        "the Paws-created follow-up inherits its parent's delegator",
        actor === "acme-user",
        { actor },
      );
    }
    const state = await proof.itemState();
    proof.expect("the item merged", state === "merged", { state });
    proof.expect(
      "both parts were filed as sub-issues, and each got exactly one Linear session",
      filed.length === 2 &&
        sessions.length === 2 &&
        filed.every((issue) => sessions.filter((s) => s.issueId === issue.id).length === 1),
      { sessions, filed },
    );
    const descriptions = proof.linear.subIssueRequests[0]?.drafts.map((draft) => draft.description);
    proof.expect(
      "each filed description contains all six headings and the corresponding acceptance list",
      descriptions?.length === 2 &&
        descriptions.every((description, index) => {
          const unit = index === 0 ? "aisle" : "store";
          return (
            JSON.stringify(description.match(/^## .+$/gm)) ===
              JSON.stringify([
                "## Problem",
                "## Evidence",
                "## Change",
                "## Hard cases",
                "## Leave alone",
                "## Acceptance",
              ]) &&
            description.includes("- Size budget: under 100 changed lines.") &&
            description.includes(`## Acceptance\n\n- [ ] An empty ${unit} has a count of zero.`)
          );
        }),
      descriptions,
    );
  },
} satisfies Proof;
