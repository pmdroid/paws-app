export const USAGE_LIMIT_RESUME_SLACK_MS = 60_000;

export class UsageLimitPause extends Error {
  override readonly name = "UsageLimitPause";
  constructor(
    readonly agent: string,
    readonly resumeAt: number,
    readonly resetsAt: number | null,
    readonly runnerId: string | null,
    readonly readyRunners?: () => Promise<readonly string[]>,
    readonly quotaOnly = false,
  ) {
    super(
      `${agent} reached its usage limit${resetsAt === null ? "" : ` until ${new Date(resetsAt).toISOString()}`}`,
    );
  }
}

export type UsageLimit = { runnerId: string; resetsAt: number | null; resumeAt: number };
