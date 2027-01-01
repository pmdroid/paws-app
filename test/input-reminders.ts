import { listOutbox, changeWorkspaceWebhooksSteps, type Db, type WebhookDelivery } from "../src/db";

export { sweepLiveness } from "../src/liveness";

export const DAY = 24 * 60 * 60_000;

export function subscribeToReminders(db: Db, workspaceId: string) {
  return db.transaction((q) =>
    changeWorkspaceWebhooksSteps(q, workspaceId, () => ({
      value: undefined,
      rows: [
        {
          id: "receiver",
          url: "https://hooks.example.test/paws",
          events: ["needs_input.reminder"],
          revision: 1,
          verified: true,
          enabled: true,
          projectId: null,
          encryptedSecret: "sealed",
        },
      ],
    })),
  );
}

export async function reminders(db: Db) {
  const rows = await listOutbox(db);
  return {
    notes: rows
      .filter((row) => row.idempotencyKey.startsWith("needs-input-reminder:"))
      .map((row) => row.payload),
    events: rows
      .filter((row) => row.target === "webhook" && row.op === "needs_input.reminder")
      .map((row) => (row.payload as WebhookDelivery).event.data),
  };
}
