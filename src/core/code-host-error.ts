const CODE_HOST_ERROR = Symbol.for("paws.code-host-error");

export class CodeHostError extends Error {
  readonly [CODE_HOST_ERROR] = true;
  readonly status?: number;
  readonly retryAtMs?: number;
  readonly tip: string | null;
  readonly branch?: string;

  constructor(
    readonly code: "refused" | "rate_limited" | "unavailable" | "branch_moved" | "push_outage",
    message: string,
    options: {
      status?: number;
      retryAtMs?: number;
      tip?: string | null;
      branch?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, options);
    this.name = "CodeHostError";
    this.status = options.status;
    this.retryAtMs = options.retryAtMs;
    this.tip = options.tip ?? null;
    this.branch = options.branch;
  }
}

export function isCodeHostError(error: unknown): error is CodeHostError {
  return error instanceof Error && CODE_HOST_ERROR in error;
}
