import "../linear-engine";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  getLinkAskSteps,
  getWorkItemSteps,
  listEvidence,
  listVisualReviewMarks,
  sessionActivitySteps,
} from "../../src/db";
import { handleVisualReviewChanges } from "../../src/evidence";
import { createAdmission, workspaceAdmitsStarts } from "../../src/scheduler";
import { createPublicationGate } from "../../src/intake";
import { createLinearFileTransfer } from "../../src/linear";
import { findOpenQuestion, getQuestion, getVisualReview } from "../../src/questions";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof } from "./harness";

const NOTE = "Move the save button left 40 px";
const SHOT1 = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("shot1")]);
const MARKED = Buffer.concat([SHOT1, Buffer.from("marked")]);
const uploads: boolean[] = [];

export default {
  covers: [
    "src/evidence/review-marks.ts",
    "src/loop/visual-review.ts",
    "src/loop/link-ask.ts",
    "src/loop/orchestrator.ts",
    "src/db/visual-reviews.ts",
    "src/questions/answer-route.ts",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "A person who started work in Paws with no Linear identity draws on its screenshot and requests changes on the Paws session. The marked PNG reaches the implementer once, a second review is approved, and the work merges without posting to Linear.",
  publicUrl: "https://paws.example",
  files: { ".gitignore": "*.png\n" },
  policy: `specVersion: "0.1"
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["true"]
    timeoutSeconds: 10
  - id: visual-proof
    kind: evidence
    gate: beforePR
    media: [image]
    minimum: 1
    approval: human
`,
  evidenceUploads: createLinearFileTransfer({
    client: {
      async query() {
        uploads.push(true);
        return {
          fileUpload: {
            success: true,
            uploadFile: {
              uploadUrl: "https://storage.example/upload",
              assetUrl: "https://uploads.linear.app/proof",
              headers: [],
            },
          },
        };
      },
    },
    auth: { ensureFresh: async () => "fake-token" },
    fetch: async () => new Response(null, { status: 200 }),
  }),
  startupGates(db) {
    const admission = createAdmission({
      db,
      workspace: workspaceAdmitsStarts({ workspace: true, githubSignIn: true, linear: null }),
    });
    const gate = createPublicationGate({
      store: db,
      linear: () => null,
      canMerge: async (itemId) => (await admission.canMerge(itemId)).ok,
    });
    return {
      admission,
      publicationReady: (itemId, phase, signal, candidate) =>
        gate.publicationReady(itemId, phase, signal, candidate),
    };
  },
  agent(input) {
    if (input.purpose !== "implement") return [];
    const second = input.prompt.includes("The reviewer requested changes");
    const markId = /\.\/\.paws-visual-review\/([0-9A-HJKMNP-TV-Z]{26})\.png/.exec(
      input.prompt,
    )?.[1];
    if (second && !markId) throw new Error("native proof: prompt is missing the mark path");
    const checkMark = second
      ? `
from pathlib import Path
marks = list(Path(".paws-visual-review").glob(f"*/${markId}.png"))
assert len(marks) == 1, marks
assert marks[0].read_bytes() == bytes.fromhex("${MARKED.toString("hex")}"), marks[0]
`
      : "";
    const shot = second ? "shot-2.png" : "shot-1.png";
    const label = second ? "shot2" : "shot1";
    const count = second ? "13" : "12";
    const message = second ? "Fix widget count" : "Count widgets";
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
${checkMark}
Path("widgets.txt").write_text("${count}\\n")
run(["git", "add", "widgets.txt"], check=True)
run(["git", "-c", "user.name=Proof", "-c", "user.email=proof@example.test", "commit", "-m", "${message}"], check=True)
Path("${shot}").write_bytes(bytes.fromhex("89504e470d0a1a0a") + b"${label}")
`,
        ],
      },
      { type: "publish_artifact", path: shot, checkId: "visual-proof" },
    ];
  },
  async run(proof) {
    uploads.length = 0;
    await seedStandaloneWorkspace(proof);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-visual-review",
        title: "Sort widgets by colour",
        brief: "Sort the widget list by colour and show the settings screen.",
        repository: "acme/widgets",
        mode: "code",
      }),
    );
    proof.expect("the work starts on the connected repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    await proof.dispatch();
    const openReview = async () => {
      const item = await proof.store.run((q) => getWorkItemSteps(q, itemId));
      if (!item) return null;
      const question = await findOpenQuestion(proof.store, item.sessionId);
      if (!question) return null;
      const ask = await proof.store.run((q) => getLinkAskSteps(q, question.id));
      return ask?.kind === "screenshots" ? { question, ask } : null;
    };
    const opened = await proof.waitFor(
      "the native visual review asks on the Paws session",
      async () => (await openReview()) !== null,
      120_000,
    );
    const first = await openReview();
    proof.expect("the native visual review opened", opened && first !== null, {
      state: await proof.itemState(),
    });
    if (!opened || first === null) return;
    const firstId = first.question.id;
    const evidence = (await listEvidence(proof.store, itemId)).find(
      (row) => row.displayName === "shot-1.png",
    );
    proof.expect("the published screenshot is evidence of the review", evidence !== undefined, {
      evidence: await listEvidence(proof.store, itemId),
    });
    if (!evidence) return;
    const root = join(process.env.PAWS_HOME!, "evidence");
    const send = async () => {
      const body = new FormData();
      body.append("questionId", firstId);
      body.append("note", NOTE);
      body.append(`mark:${evidence.id}`, new Blob([MARKED]), "mark.png");
      const encoded = new Response(body);
      const type = encoded.headers.get("content-type")!;
      const bytes = await encoded.arrayBuffer();
      return (await handleVisualReviewChanges(
        new Request("https://paws.example/api/visual-review-changes", {
          method: "POST",
          headers: {
            "content-type": type,
            "content-length": String(bytes.byteLength),
          },
          body: new Uint8Array(bytes),
        }),
        {
          store: proof.store,
          root,
          principal: { workspaceId: WORKSPACE, userId: ADMIN },
          sessionIds: [],
          submit: (input) => proof.decideLinkAsk({ ...input, decision: "changes" }),
          now: Date.now,
        },
      ))!;
    };
    const response = await send();
    proof.expect(
      "the starter's marked screenshot is accepted",
      response.status === 200 && JSON.stringify(await response.json()) === '{"ok":true,"marks":1}',
      response.status,
    );
    const review = await getVisualReview(proof.store, firstId);
    const mark = (await listVisualReviewMarks(proof.store, firstId))[0];
    proof.expect(
      "the review records the change request with the mark",
      review?.outcome === "changes_requested" &&
        review.feedback === NOTE &&
        review.answeredBy === `paws:${ADMIN}` &&
        mark?.evidenceId === evidence.id &&
        readFileSync(join(root, mark.id)).equals(MARKED) &&
        readFileSync(join(root, evidence.id)).equals(SHOT1),
      { review, mark },
    );
    const answered = await getQuestion(proof.store, firstId);
    proof.expect(
      "the question is answered by the Paws account",
      answered?.status === "answered" && answered.answeredBy === `paws:${ADMIN}`,
      answered,
    );
    const activity = await proof.store.run((q) =>
      sessionActivitySteps(q, { itemId, sessionIds: [] }),
    );
    proof.expect(
      "the Paws session history shows the change request",
      activity.some(
        (entry) =>
          entry.body ===
          `Ada requested changes to ${review?.headCommit?.slice(0, 7)} in Paws: ${NOTE}`,
      ),
      activity,
    );
    const duplicate = await send();
    proof.expect(
      "a repeated submission changes nothing",
      duplicate.status === 409 &&
        (await listVisualReviewMarks(proof.store, firstId)).length === 1 &&
        (await getVisualReview(proof.store, firstId))?.outcome === "changes_requested",
      duplicate.status,
    );
    const secondOpened = await proof.waitFor(
      "the implementer receives the mark and publishes a new review",
      async () => {
        const open = await openReview();
        return open !== null && open.question.id !== firstId;
      },
      120_000,
    );
    const second = await openReview();
    proof.expect(
      "a second native review asks about the new screenshot",
      secondOpened && second !== null && second.question.id !== firstId,
      { second: second?.question.id ?? null },
    );
    if (!second) return;
    const implementers = proof.launches.filter((launch) => launch.purpose === "implement");
    proof.expect(
      "the marked screenshot and note reach the implementer once",
      implementers.length === 2 &&
        implementers[1]!.prompt.includes(NOTE) &&
        implementers[1]!.prompt.includes(`.paws-visual-review/${mark!.id}.png`),
      implementers.map((launch) => launch.prompt.slice(-500)),
    );
    const approved = await proof.decideLinkAsk({
      questionId: second.question.id,
      decision: "approve",
      note: null,
      answeredBy: `paws:${ADMIN}`,
      actor: { workspaceId: WORKSPACE, userId: ADMIN, name: "Ada" },
    });
    proof.expect("the second native review is approved", approved === "answered", approved);
    const merged = await proof.waitFor(
      "the native work merges after visual review",
      async () =>
        ["merged", "failed", "manual", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "the work merges with its pull request",
      merged && (await proof.itemState()) === "merged" && proof.github.opened.length === 1,
      { state: await proof.itemState(), opened: proof.github.opened.length },
    );
    await proof.flushLinear();
    proof.expect(
      "nothing was posted or uploaded to Linear",
      proof.linear.questions.length === 0 &&
        proof.linear.progress.length === 0 &&
        uploads.length === 0,
      {
        questions: proof.linear.questions,
        progress: proof.linear.progress,
        uploads: uploads.length,
      },
    );
  },
} satisfies Proof;
