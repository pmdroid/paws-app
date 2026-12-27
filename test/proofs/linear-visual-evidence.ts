import "../linear-engine";
import { findOpenQuestion } from "../../src/questions";
import { listOutbox } from "../../src/db";
import { createLinearFileTransfer } from "../../src/linear";
import { seed } from "../pglite-fixtures";
import { ACME, type Proof } from "./harness";

const asset = "https://uploads.linear.app/proof";
const uploads: boolean[] = [];
const names = ["review.png", "one.png", "two.png", "three.png", "four.png", "large.png"];

export default {
  covers: ["src/loop/**"],
  summary: "Closeout screenshots appear inline in the Linear review ask and pull request response.",
  ciPending: true,
  files: { ".gitignore": "*.png\n" },
  delegatePayload: { organizationId: "org", agentSession: { creatorId: "acme-user" } },
  publicUrl: "https://paws.example",
  policy: `specVersion: "0.1"
items:
  - { id: visual-review, kind: evidence, gate: beforePR, media: [image], minimum: 1, approval: human }
  - { id: visual-proof, kind: evidence, gate: beforePR, media: [image], minimum: 5 }
`,
  evidenceUploads: createLinearFileTransfer({
    client: {
      async query(_query, variables) {
        uploads.push((variables as { makePublic: boolean }).makePublic);
        return {
          fileUpload: {
            success: true,
            uploadFile: {
              uploadUrl: "https://storage.example/upload",
              assetUrl: asset,
              headers: [],
            },
          },
        };
      },
    },
    auth: { ensureFresh: async () => "fake-token" },
    fetch: async () => new Response(null, { status: 200 }),
  }),
  agent(input) {
    return [
      {
        type: "terminal",
        command: "python3",
        cwd: input.worktree,
        args: [
          "-c",
          `
from pathlib import Path
from subprocess import run
Path("widgets.txt").write_text("12\\n")
run(["git", "add", "widgets.txt"], check=True)
run(["git", "-c", "user.name=Proof", "-c", "user.email=proof@example.test", "commit", "-m", "Count widgets"], check=True)
for name in ${JSON.stringify(names)}:
    Path(name).write_bytes(bytes.fromhex("89504e470d0a1a0a") + (b"x" * (11 * 1024 * 1024 if name == "large.png" else 8)))
`,
        ],
      },
      ...names.map((path, i) => ({
        type: "publish_artifact" as const,
        path,
        checkId: i === 0 ? "visual-review" : "visual-proof",
      })),
    ];
  },
  async run(proof) {
    await seed(proof.store, (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "reviewer",
        linearUserId: "acme-user",
        name: "Reviewer",
        email: "reviewer@example.test",
      }),
    );
    await proof.delegate();
    const question = () =>
      proof.linear.questions.find((ask) => ask.body.includes("need your visual review"));
    if (!(await proof.waitFor("the screenshots ask", () => Boolean(question()))))
      throw new Error("Missing screenshots ask");
    const open = (await findOpenQuestion(proof.store, ACME.sessionId))!;
    const outbox = await listOutbox(proof.store, ACME.sessionId);
    proof.expect(
      "the review screenshot upload precedes the ask",
      outbox.some((row) => row.op === "linear.evidence" && row.status === "sent") &&
        question()!.body.includes(`![review.png](<${asset}>)`),
      question()!.body,
    );
    const decision = await proof.decideLinkAsk({
      questionId: open.id,
      decision: "approve",
      actor: { workspaceId: "workspace", userId: "reviewer", name: "Reviewer" },
      answeredBy: "acme-user",
      note: null,
    });
    const response = () =>
      proof.linear.progress.find((post) =>
        post.body.includes("CI checks and merging will continue"),
      );
    await proof.waitFor("the pull request response", () => Boolean(response()));
    const body = response()?.body ?? "";
    proof.expect(
      "the accepted head's six images yield four linked embeds",
      proof.github.opened.length === 1 &&
        body.includes("**Proof**") &&
        body
          .split("\n")
          .filter(
            (line) =>
              line.startsWith("[![") &&
              line.includes(`](<${asset}>)](<https://paws.example/evidence/`),
          ).length === 4,
      { decision, body },
    );
    proof.expect(
      "the oversized image stays a Paws link and all four uploads are private",
      /\n\[large\.png\]\(<https:\/\/paws\.example\/evidence\/[^>]+>\)/.test(body) &&
        uploads.length === 4 &&
        uploads.every((isPublic) => isPublic === false),
      { body, uploads },
    );
  },
} satisfies Proof;
