

export type ReconciliationRequest = { itemId: string; token: string };

export type ReconciliationEffect = { itemId: string; kind: string; token: string };

export type ReconciliationIdentity = {
  delegationId: string;
  issueId: string;
  taskKey: string | null;
  sessionId: string;
  organizationId: string;
  teamId: string;
  appUserId: string;
  clientId: string;
  creatorId: string | null;
  actorId: string | null;
  generation: number;
};

export type ReconciliationTarget = { itemId: string; workspaceId: string };

export type RelationItem = ReconciliationTarget & { issueId: string; delegationId: string };
