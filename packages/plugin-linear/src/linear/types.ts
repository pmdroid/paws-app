import type { SelectOption, SessionUrl } from "../../../../src/plugins/bundled-host";

export type ActivityReceipt = { id: string };

export type AuthSignal = {
  url: string;
  userId?: string;
  providerName?: string;
};

export type Elicitation = {
  sessionId: string;
  questionId?: string;
  body: string;
  id?: string;
  options?: readonly (string | SelectOption)[];
  auth?: AuthSignal;
};

export type SessionElicitation = Elicitation;

export type StatusUpdate = {
  linearIssueId: string;
  stateType: "started" | "completed" | "canceled";
};

export type SessionOnIssue = {
  issueId: string;
  externalUrls?: readonly SessionUrl[];
};

export type SessionOnComment = {
  commentId: string;
  externalUrls?: readonly SessionUrl[];
};

export type SessionReceipt = { id: string };

export type IssueAttachment = {
  id: string;
  issueId: string;
  title: string;
  subtitle?: string;
  url: string;
  evidence?: boolean;
};
