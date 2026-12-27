
import { type RunnerHelperResult } from "../runner-protocol";

export type ConversationTurn = {
  commandId: string;
  sessionId: string;
  result: RunnerHelperResult | null;
  expired: boolean;
};
