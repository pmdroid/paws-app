import { enqueueOutbox, listOutbox, listWorkItemsByStates } from "../../src/db";
import { type Proof } from "./harness";
import repeated from "./merge-repeated-failure";

const FAILURE = "Git process cleanup could not be verified";
let seeded = false;

export default {
  ...repeated,
  covers: ["src/questions/lifecycle.ts", "src/db/outbox.ts"],
  summary:
    "A terminal response is already in the session generation when the merge lane asks; the question still reaches Linear.",
  gitFault: (args, state) =>
    state === "merge_queue" && args.join(" ") === "rev-parse refs/paws/upstream-main"
      ? seeded
        ? FAILURE
        : "Waiting for the terminal response"
      : null,
  async run(proof) {
    seeded = false;
    await proof.delegate();
    await proof.waitFor(
      "the item reaches the merge queue",
      async () => (await proof.itemState()) === "merge_queue",
    );
    const [item] = await listWorkItemsByStates(proof.store, ["merge_queue"]);
    const session = item!.sessionKey!;
    await enqueueOutbox(proof.store, {
      target: "linear",
      op: "activity",
      orderingKey: session,
      idempotencyKey: `conversation:proof:${item!.id}:0`,
      payload: { sessionId: session, kind: "response", body: "Answered in chat." },
    });
    seeded = true;
    await proof.waitFor(
      "the item asks after repeated merge failures",
      async () => (await proof.itemState()) === "awaiting_input",
      120_000,
    );
    const elicitations = async () =>
      (await listOutbox(proof.store, session)).filter((row) => row.op === "elicitation");
    const shown = await proof.waitFor(
      "the question reaches Linear and its delivery is recorded",
      async () =>
        proof.linear.questions.some((q) => q.body.includes(FAILURE)) &&
        (await elicitations()).some((row) => row.status === "sent"),
    );
    const rows = await elicitations();
    proof.expect(
      "the question after the terminal response is delivered, not dropped by the session fence",
      shown && rows.length === 1 && rows[0]!.status === "sent" && rows[0]!.delivery === "ordered",
      { rows, questions: proof.linear.questions },
    );
  },
} satisfies Proof;
