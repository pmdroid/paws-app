type QuestionOwner = {
  itemId: string;
  sessionId: string;
  runId: string | null;
  version?: number;
};
export class StaleQuestionOwner extends Error {
  constructor(
    readonly owner: QuestionOwner,
    readonly reason: "session" | "run" | "version" | "pending" | "item",
    readonly currentVersion?: number,
  ) {
    super("Question owner is stale");
  }
}

export function assertQuestionOwner(
  owner: QuestionOwner,
  item: {
    sessionKey: string | null;
    currentRunId: string | null;
    version: number;
    cancelRequested: boolean;
    state: string;
  } | null,
  pending = false,
): asserts item {
  if (!item) throw new StaleQuestionOwner(owner, "item");
  if (owner.runId !== null && owner.runId !== item.currentRunId)
    throw new StaleQuestionOwner(owner, "run");
  if (item.cancelRequested) throw new StaleQuestionOwner(owner, "item");
  if (owner.sessionId !== item.sessionKey) throw new StaleQuestionOwner(owner, "session");
  if (owner.version !== undefined && owner.version !== item.version)
    throw new StaleQuestionOwner(owner, "version", item.version);
  if (pending && item.state !== "verifying") throw new StaleQuestionOwner(owner, "pending");
}
