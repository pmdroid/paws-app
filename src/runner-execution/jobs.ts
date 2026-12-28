import { z } from "zod";
import { StoredRunnerCommandSchema, type RunnerCommand } from "../runner-protocol";

export const ExecutionIdSchema = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const WorkCommandSchema = StoredRunnerCommandSchema.refine((command) =>
  ["run", "review", "checks", "probe", "login_check", "helper"].includes(command.type),
).transform(
  (command) =>
    command as Extract<
      RunnerCommand,
      { type: "run" | "review" | "checks" | "probe" | "login_check" | "helper" }
    >,
);
export const RunnerJobSchema = z.strictObject({
  executionId: ExecutionIdSchema,
  command: WorkCommandSchema,
  // Why: Paws sent the sign-in for this turn, so the worker removes it at the end.
  managedSignIn: z.literal(true).optional(),
});
export type RunnerJob = z.infer<typeof RunnerJobSchema>;
