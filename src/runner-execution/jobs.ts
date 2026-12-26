import { z } from "zod";
import { StoredRunnerCommandSchema, type RunnerCommand } from "../runner-protocol";

export const ExecutionIdSchema = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const WorkCommandSchema = StoredRunnerCommandSchema.refine((command) =>
  ["run", "review", "task", "checks", "probe", "login_check", "helper"].includes(command.type),
).transform(
  (command) =>
    command as Extract<
      RunnerCommand,
      { type: "run" | "review" | "task" | "checks" | "probe" | "login_check" | "helper" }
    >,
);
export const RunnerJobSchema = z.strictObject({
  executionId: ExecutionIdSchema,
  command: WorkCommandSchema,
  credentials: z.strictObject({ certificate: z.string().min(1).max(16_384) }).optional(),
});
export type RunnerJob = z.infer<typeof RunnerJobSchema>;
