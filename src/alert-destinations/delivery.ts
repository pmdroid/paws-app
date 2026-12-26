import { dashboardUrl } from "../dashboard-links";
import {
  alertDestinationsSteps,
  OutboxFinalDisposition,
  workspaceNameSteps,
  type AlertDelivery,
  type Db,
  type OutboxDeliveryContext,
  type OutboxRow,
} from "../db";
import type { DeliveryTransport } from "../workspace-webhooks";
import { readChatDestination, sendChat, type AlertMessage } from "./chat";

export type AlertDestinationOptions = {
  store: Db;
  secretsDir: string;
  origin: string;
  transport?: DeliveryTransport;
};

export async function alertMessage(
  { store, origin }: AlertDestinationOptions,
  alert: AlertDelivery,
): Promise<AlertMessage> {
  const workspace = (await store.run((q) => workspaceNameSteps(q, alert.workspaceId))) ?? "Paws";
  return {
    workspace,
    title: alert.title,
    text: alert.text,
    link: dashboardUrl(origin, alert.page),
  };
}

export function alertDeliverer(options: AlertDestinationOptions) {
  const { store, secretsDir, transport } = options;
  return async (row: OutboxRow, context: OutboxDeliveryContext) => {
    const alert = row.payload as AlertDelivery;
    const on = async () =>
      (await store.run((q) => alertDestinationsSteps(q, alert.workspaceId))).chat;
    const chat = (await on()) ? await readChatDestination(secretsDir, alert.workspaceId) : null;
    if (!chat) throw new OutboxFinalDisposition("dropped", "Chat alerts are off.");
    const { signal, isCurrent } = context;
    await sendChat(
      chat,
      await alertMessage(options, alert),
      { signal, beforeSend: async () => (await on()) && (await isCurrent()) },
      transport,
    );
  };
}
