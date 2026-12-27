import type { z } from "zod";
import { callHelper } from "../helper-models";
import type { Db } from "../db";

export type IntakeHelper = (input: {
  workspaceId?: string;
  purpose: "select_repository";
  signal: AbortSignal;
  prompt: string;
  schema: z.ZodType;
}) => Promise<unknown>;

export function createIntakeHelper(
  store: Db,
  secretsDir: string,
  model?: Parameters<typeof callHelper>[0]["model"],
): IntakeHelper {
  return async ({ workspaceId, ...input }) => {
    if (!workspaceId) return null;
    const result = await callHelper({ store, secretsDir, model }, { ...input, workspaceId });
    return "answer" in result ? result.answer : null;
  };
}
