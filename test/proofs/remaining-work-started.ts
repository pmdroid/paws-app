import { followUpMember } from "../follow-up-member";
import { followUpSessionOwner } from "../../src/linear";
import { listWorkItems, workStartSteps } from "../../src/db";
import { join } from "node:path";
import { ACME, ACME_B, type Proof } from "./harness";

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
    "src/loop/left-for-later.ts",
    "src/follow-ups/save.ts",
    "src/linear/**",
    "packages/plugin-linear/src/linear/**",
    "src/db/items.ts",
  ],
  summary:
    "A merge saves both remaining parts for the delegator in Paws and links them in the original Linear session.",
  secondIssue: true,
  delegatePayload: { organizationId: "org", agentSession: { creatorId: "acme-user" } },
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
    await proof.store.run((q) =>
      q.exec(
        q.orm.insert(q.t.workspace).values({
          id: "workspace",
          name: "Acme",
          linearOrganizationId: "org",
          createdAt: 1,
        }),
      ),
    );
    await followUpMember(proof.store, "acme-user", proof.origin, "widgets");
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
    const replies = () =>
      proof.linear.progress.filter(
        ({ kind, body, sessionId }) =>
          kind === "response" && sessionId === ACME.sessionId && body.includes("Left for later"),
      );
    await proof.waitFor(
      "the original session receives the remaining parts",
      () => !!replies().length,
      150_000,
    );
    const items = await listWorkItems(proof.store);
    const parent = items.find((item) => item.linearIssueId === ACME.issueId);
    proof.expect("the item merged", parent?.state === "merged", parent?.state);
    const children = items.filter((item) => !item.linearIssueId);
    const starts = await Promise.all(
      children.map((child) => proof.store.run((q) => workStartSteps(q, child.id))),
    );
    const body = replies()[0]?.body;
    proof.expect(
      "both parts are proposed for the delegator and linked once in the original session",
      children.length === 2 &&
        replies().length === 1 &&
        children.every(
          (item) =>
            item.state === "proposed" &&
            body?.includes("/dashboard/issues/" + item.key) &&
            body.includes(item.title),
        ) &&
        starts.every((start) => start?.proposedBy === "ada" && !start.startedAt),
      { body, items: children.map((item) => item.key) },
    );
    proof.expect(
      "no issue, project or child session was created in Linear",
      !("createSubIssues" in proof.linear) &&
        !("createPlanProject" in proof.linear) &&
        !proof.linear.issueSessions.length,
      "createSubIssues" in proof.linear,
    );
    proof.linear.briefParents.set(ACME_B.issueId, ACME.issueId);
    proof.linear.briefCreators.set(ACME_B.issueId, "app");
    const actor = await followUpSessionOwner(
      proof.store,
      proof.linear,
      ACME_B.issueId,
      "org",
      "app",
    );
    proof.expect(
      "a follow-up filed before the update still inherits its parent's delegator",
      actor === "acme-user",
      { actor },
    );
    const descriptions = ["aisle", "store"].map(
      (unit) =>
        children.find((item) => item.title === part(unit).title)?.brief?.issue.description ?? "",
    );
    proof.expect(
      "each saved description contains all six headings and the corresponding acceptance list",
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
