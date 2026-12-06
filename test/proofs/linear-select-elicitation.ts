import { createHmac } from "node:crypto";
import { enqueueOutbox } from "../../src/db";
import { createInboxStore, handleLinearWebhook } from "../../src/linear";
import type { Proof } from "./harness";

export default {
  covers: ["src/linear/events.ts", "src/linear/sessions.ts", "src/loop/dispatch.ts"],
  summary: "Linear receives select options, and a signed reply keeps its author and signal.",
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
    const store = createInboxStore(proof.store);
    const secret = "linear-proof-secret";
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
    const response = await handleLinearWebhook(
      new Request("http://localhost/webhooks/linear", {
        method: "POST",
        body,
        headers: {
          "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
          "linear-delivery": "select-delivery",
        },
      }),
      secret,
      { store },
    );
    const reply = (await store.listUnhandled())[0];
    proof.expect(
      "the signed and persisted prompt exposes its author, signal and metadata",
      response.ok &&
        reply?.actorId === "actual-author" &&
        reply.signal === "select" &&
        Bun.deepEquals(reply.signalMetadata, signalMetadata),
      reply,
    );
  },
} satisfies Proof;
