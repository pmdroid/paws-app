import type { z } from "zod";
import type { costContracts } from "../src/costs";
import type { destinationContracts } from "../src/alert-destinations";
import type { webhookContracts } from "../src/workspace-webhooks";
import type { CostRow, CostTotals } from "../src/dashboard/src/client/costs";
import type { WebhookSetupInvite } from "../src/dashboard/src/client/webhook-setup";

type Reply<T extends { responses: { 200: z.ZodType } }> = z.infer<T["responses"][200]>;
type Fits<View, Response extends View> = Response;
type Costs = typeof costContracts;
type Alerts = typeof destinationContracts;
type Webhooks = typeof webhookContracts;
import type { Destinations } from "../src/dashboard/src/client/costs-settings";
type Subscription = {
  id: string;
  url: string;
  events: string[];
  projectId: string | null;
  enabled: boolean;
  verified?: boolean;
};
type Listing = {
  subscriptions: Subscription[];
  setup: WebhookSetupInvite | null;
  eventTypes: string[];
  projects: { id: string; name: string }[];
  receiverHints: { invite: string; issued: string }[];
};
export type Responses = [
  Fits<{ total: CostTotals; entries: CostRow[] }, Reply<Costs["costs"]>>,
  Fits<{ monthlyUsd: number | null }, Reply<Costs["budget" | "save"]>>,
  Fits<Destinations, Reply<Alerts["list" | "save"]>>,
  Fits<{ sent: true }, Reply<Alerts["test"]>>,
  Fits<Listing, Reply<Webhooks["list"]>>,
  Fits<{ workspaceId: string; subscription: Subscription }, Reply<Webhooks["redeem"]>>,
  Fits<{ deleted: true }, Reply<Webhooks["remove"]>>,
  Fits<{ revoked: true }, Reply<Webhooks["revoke"]>>,
];
