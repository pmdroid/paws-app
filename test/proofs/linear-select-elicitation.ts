import { enqueueOutbox } from "../../src/db";
import { parseAgentEvent } from "../../src/linear";
import type { Proof } from "./harness";

export default {
  covers: [
    "packages/plugin-linear/src/linear/events.ts",
    "packages/plugin-linear/src/linear/sessions.ts",
    "src/loop/dispatch.ts",
  ],
  summary: "Linear receives select options, and a reply keeps its author and signal.",
  agent: () => [],
  async run(proof) {
    const sessionId = "select-session";
    const options = [{ label: "Approve", value: "approve" }];
    for (const [body, choices] of [
      ["Approve this change?", { options }],
      ["Any other notes?", {}],
    ] as const) {
      await enqueueOutbox(proof.store, {
        target: "linear",
        op: "elicitation",
        orderingKey: sessionId,
        idempotencyKey: body,
        payload: { sessionId, body, ...choices },
      });
    }
    await proof.flushLinear();
    const [select, plain] = proof.linear.elicitationInputs;
    proof.expect(
      "the select elicitation sends its label and value",
      select?.["signal"] === "select" && Bun.deepEquals(select["signalMetadata"], { options }),
      select,
    );
    proof.expect(
      "the plain elicitation sends no signal or metadata",
      plain !== undefined && !("signal" in plain) && !("signalMetadata" in plain),
      plain,
    );

    const signalMetadata = { value: "approve" };
    const body = JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: Date.now(),
      agentSession: { id: sessionId, issueId: "select-issue" },
      agentActivity: {
        id: "select-answer",
        userId: "fallback-user",
        promptAuthor: { id: "actual-author" },
        content: { type: "prompt", body: "Approve" },
        signal: "select",
        signalMetadata,
      },
    });
    const reply = parseAgentEvent(body, "select-delivery", Date.now());
    proof.expect(
      "the prompt exposes its author, signal and metadata",
      reply?.actorId === "actual-author" &&
        reply.signal === "select" &&
        Bun.deepEquals(reply.signalMetadata, signalMetadata),
      reply,
    );
  },
} satisfies Proof;
