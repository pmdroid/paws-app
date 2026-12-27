import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getWorkItemSteps, listWorkItemEventRows, sessionActivitySteps } from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import {
  handleWorkFilesRequest,
  listWorkItemFiles,
  WORK_FILE_MAX_BYTES,
  WORK_FILES_API_PATH,
} from "../../src/work-files";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof } from "./harness";

const CSV = "shelf,widgets\r\nA,12\r\nÜbergröße,0\r\n";
const QUESTION = "Should empty shelves be listed?";
const ANSWER = "List empty shelves too.";
const TOO_LARGE = "Export every shelf photo";
const ARCHIVE = "Pack the shelf counts";
const PUBLIC_URL = "https://paws.example";
const SETTLED = ["completed", "failed", "manual", "cancelled", "awaiting_input"];

const say = (text: string) => ({
  type: "update" as const,
  update: {
    sessionUpdate: "agent_message_chunk" as const,
    content: { type: "text" as const, text },
  },
});

export default {
  covers: [
    "src/work-start/**",
    "src/work-files/**",
    "src/loop/orchestrator.ts",
    "src/db/tasks.ts",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Work started in Paws with no issue, saved as an artifact, asks its person a question and then publishes a CSV file. The finished message links the file, which downloads byte for byte, also after a restart. A file over the limit or of a refused type leaves the work unfinished with a message that says why. No pull request opens.",
  linearTaskModes: true,
  publicUrl: PUBLIC_URL,
  agent(input) {
    if (input.purpose !== "artifact") return [];
    if (input.prompt.includes(TOO_LARGE)) {
      writeFileSync(join(input.worktree, "photos.csv"), Buffer.alloc(WORK_FILE_MAX_BYTES + 1, "a"));
      return [
        { type: "publish_artifact", path: "photos.csv" },
        say("photos.csv is too large to publish."),
      ];
    }
    if (input.prompt.includes(ARCHIVE)) {
      writeFileSync(join(input.worktree, "shelves.zip"), Buffer.from("504b030414000000", "hex"));
      return [{ type: "publish_artifact", path: "shelves.zip" }, say("Packed the counts.")];
    }
    if (!input.prompt.includes(ANSWER)) return [{ type: "ask_team", question: QUESTION }];
    writeFileSync(join(input.worktree, "shelves.csv"), CSV);
    return [
      { type: "publish_artifact", path: "shelves.csv" },
      say("The shelf counts include empty shelves."),
    ];
  },
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const start = async (title: string) => {
      const started = await proof.store.transaction((q) =>
        saveAndStartWorkSteps(q, {
          actor: { workspaceId: WORKSPACE, userId: ADMIN },
          idempotencyKey: title,
          title,
          brief: "Write the shelf counts as a file.",
          mode: "artifact",
        }),
      );
      proof.expect(`"${title}" starts with no repository`, started.ok, started);
      if (!started.ok) throw new Error(`"${title}" did not start`);
      return started.item.id;
    };
    const read = async (itemId: string) =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
    const settle = async (itemId: string) => {
      await proof.dispatch();
      await proof.waitFor("the file work settles", async () =>
        SETTLED.includes((await read(itemId)).state),
      );
      return await read(itemId);
    };
    const activity = (itemId: string) =>
      proof.store.run((q) => sessionActivitySteps(q, { itemId, sessionIds: [] }));

    const itemId = await start("Export shelf counts");
    const asked = await settle(itemId);
    const question = await findOpenQuestion(proof.store, asked.sessionId);
    proof.expect(
      "the agent asked the person during the work",
      asked.state === "awaiting_input" && question?.body.includes(QUESTION) === true,
      { state: asked.state, question: question?.body },
    );
    await proof.answerQuestionInPaws({
      questionId: question!.id,
      answer: ANSWER,
      answeredBy: `paws:${ADMIN}`,
      answeredByName: "Ada",
    });
    await proof.waitFor(
      "the file work finishes",
      async () => (await read(itemId)).state === "completed",
    );
    const completions = (await listWorkItemEventRows(proof.store, itemId))
      .filter((row) => row.toState === "completed")
      .map((row) => row.event);
    proof.expect(
      "the file completes once with artifact_completed",
      completions.length === 1 && completions[0] === "artifact_completed",
      completions,
    );
    const launch = proof.launches.find((entry) => entry.purpose === "artifact");
    proof.expect(
      "the agent was told to publish its files, what Paws keeps and how to ask",
      launch?.prompt.includes("publish each one with publish_artifact") === true &&
        launch.prompt.includes("up to 10 MiB each") &&
        launch.prompt.includes("no ZIP and no Office files") &&
        launch.prompt.includes("Use ask_team when a product decision is required.") &&
        !launch.prompt.includes("can't host files"),
      launch?.prompt.slice(0, 900),
    );
    const files = await listWorkItemFiles(proof.store, itemId, "output");
    const path = `${WORK_FILES_API_PATH}/${files[0]?.id}`;
    const responses = (await activity(itemId)).filter((entry) => entry.kind === "response");
    proof.expect(
      "the finished message lists the file with its link",
      files.length === 1 &&
        responses.length === 1 &&
        responses[0]!.body.includes("The shelf counts include empty shelves.") &&
        responses[0]!.body.includes(`- [shelves.csv](<${PUBLIC_URL}${path}>)`),
      { files, responses },
    );
    const download = async () => {
      const response = await handleWorkFilesRequest(new Request(`${PUBLIC_URL}${path}`), {
        store: proof.store,
        storage: { root: join(process.env.PAWS_HOME!, "work-files") },
        principal: {
          workspaceId: WORKSPACE,
          userId: ADMIN,
          role: "admin",
          authenticatedAt: Date.now(),
          teamIds: [],
        },
      });
      return Buffer.from(await response!.arrayBuffer());
    };
    proof.expect("the CSV downloads byte for byte", (await download()).equals(Buffer.from(CSV)));
    await proof.restart();
    proof.expect(
      "the CSV downloads byte for byte after a restart",
      (await download()).equals(Buffer.from(CSV)),
    );

    const large = await start(TOO_LARGE);
    const largeState = (await settle(large)).state;
    const largeActivity = await activity(large);
    proof.expect(
      "a file over the limit leaves the work unfinished and the session says why",
      largeState !== "completed" &&
        largeActivity.every((entry) => entry.kind !== "response") &&
        largeActivity.some(
          (entry) =>
            entry.kind === "error" &&
            entry.body.includes("published no file, so this work isn't finished") &&
            entry.body.includes("up to 10 MiB each") &&
            entry.body.includes("photos.csv is too large to publish."),
        ),
      { state: largeState, activity: largeActivity },
    );

    const archive = await start(ARCHIVE);
    const archiveState = (await settle(archive)).state;
    const archiveActivity = await activity(archive);
    proof.expect(
      "a refused upload shows in the session and leaves the work unfinished",
      archiveState !== "completed" &&
        archiveActivity.some(
          (entry) =>
            entry.kind === "error" &&
            entry.body.startsWith("shelves.zip was not saved. Paws can't"),
        ),
      { state: archiveState, activity: archiveActivity },
    );

    proof.expect("no pull request opened", proof.github.opened.length === 0, proof.github.opened);
    await proof.flushLinear();
    proof.expect(
      "nothing was posted to Linear",
      proof.linear.progress.length === 0 && proof.linear.questions.length === 0,
      { progress: proof.linear.progress, questions: proof.linear.questions },
    );
  },
} satisfies Proof;
