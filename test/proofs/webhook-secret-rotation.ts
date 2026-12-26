import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { pawsPaths, saveGitHubWebhookSecrets } from "../../src/config";
import { sealSecret, useDatabaseSecrets } from "../../src/credentials";
import { readSecretSteps, secretVersionsSteps, writeSecretSteps } from "../../src/db";
import { startServer } from "../../src/server";
import { gitHubHost } from "../github-host";
import { tempHome } from "../helpers";
import type { Proof } from "./harness";

export default {
  covers: [
    "packages/plugin-github/src/host/github-webhook.ts",
    "src/server/code-host-webhook.ts",
    "src/server/webhook-secret-refresh.ts",
  ],
  summary: "GitHub accepts a pending secret saved by another instance after one on-demand refresh.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const home = tempHome();
    const { secretsDir } = pawsPaths(home);
    const name = "github-browser-app.json";
    const webhookSecret = "current-fixture-secret";
    const pendingWebhookSecret = "pending-fixture-secret";
    const body = { zen: "Keep it logically awesome." };
    const payload = JSON.stringify(body);
    let refreshes = 0;
    await saveGitHubWebhookSecrets(home, { webhookSecret });
    const table = await useDatabaseSecrets(
      {
        ...db,
        run: (steps) => {
          if (steps === secretVersionsSteps) refreshes += 1;
          return db.run(steps);
        },
      },
      secretsDir,
      { refreshMs: 60_000 },
    );
    const accepted: string[] = [];
    const bodies: unknown[] = [];
    const server = startServer({
      port: 0,
      webhooks: false,
      codeHost: gitHubHost(
        { store: db, home },
        {
          async accept(delivery) {
            accepted.push(delivery.deliveryId);
            bodies.push(delivery.body);
          },
        },
      ),
    });
    const send = async (deliveryId: string, signature?: string) =>
      (
        await fetch(`http://127.0.0.1:${server.port}/webhooks/github`, {
          method: "POST",
          headers: {
            "x-github-delivery": deliveryId,
            "x-github-event": "ping",
            ...(signature === undefined ? {} : { "x-hub-signature-256": signature }),
          },
          body: payload,
        })
      ).status;
    const sign = (secret: string) =>
      `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
    try {
      const initialReads = refreshes;
      const unsigned = await send("unsigned");
      const malformed = await send("malformed", "bad");
      const known = await send("known", sign(webhookSecret));
      proof.expect(
        "unsigned, malformed, and known signatures skip the refresh",
        unsigned === 401 && malformed === 401 && known === 200 && refreshes === initialReads,
        { unsigned, malformed, known, refreshes: refreshes - initialReads },
      );

      const row = sealSecret(
        secretsDir,
        name,
        JSON.stringify({ webhookSecret, pendingWebhookSecret }),
      );
      const previous = await db.run((q) => readSecretSteps(q, name));
      await db.run((q) => writeSecretSteps(q, name, row, previous!.version));
      const pending = await send("pending", sign(pendingWebhookSecret));
      const current = await send("current", sign(webhookSecret));
      proof.expect(
        "the pending and current secrets verify after exactly one refresh",
        pending === 200 &&
          current === 200 &&
          refreshes === initialReads + 1 &&
          accepted.join(",") === "known,pending,current",
        { pending, current, refreshes: refreshes - initialReads, accepted },
      );
      proof.expect(
        "all verified deliveries reach the inbox with the parsed body",
        Bun.deepEquals(bodies, [body, body, body]),
        { bodies },
      );
    } finally {
      await server.stop(true);
      await table.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
} satisfies Proof;
