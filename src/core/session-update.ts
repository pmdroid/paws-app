export type ActivityKind = "thought" | "action" | "elicitation" | "response" | "error";

export type ActionDetails = {
  action: string;
  parameter: string;
  result?: string;
};

export type ProgressUpdate = {
  sessionId: string;
  kind: ActivityKind;
  body: string;
  id?: string;
  action?: ActionDetails;
  ephemeral?: boolean;
};

export type SelectOption = { label?: string; value: string };

export type SessionPlanStep = {
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
};

export type SessionUrl = { label: string; url: string };

export type SessionUpdate = {
  sessionId: string;
  plan?: readonly SessionPlanStep[];
  externalUrls?: readonly SessionUrl[];
  addedExternalUrls?: readonly SessionUrl[];
  removedExternalUrls?: readonly string[];
  summary?: string | null;
};
