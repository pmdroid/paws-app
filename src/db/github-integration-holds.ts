import { eq, sql } from "drizzle-orm";
import { type Q } from "./db";

export type GitHubIntegrationHoldRow = {
  question_id: string;
  item_id: string;
  phase: string;
  item_version: number;
  session_generation: number;
  current_run_id: string | null;
  checkpoint: string;
  authority: string;
  status: string;
};

export type NewGitHubIntegrationHold = {
  questionId: string;
  itemId: string;
  phase: string;
  itemVersion: number;
  sessionGeneration: number;
  currentRunId: string | null;
  checkpoint: string;
  authority: string;
};

export function* nudgeJobRunAtSteps(q: Q, jobId: number, now: number) {
  const job = q.t.job;
  const later = sql`GREATEST(${job.runAt}, ${now})`;
  const sooner = sql`LEAST(${job.runAt}, ${now})`;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ runAt: sql`CASE WHEN ${job.status} = 'running' THEN ${later} ELSE ${sooner} END` })
      .where(eq(job.id, jobId)),
  );
}
