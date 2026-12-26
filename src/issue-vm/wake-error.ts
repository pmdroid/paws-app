export class BoatIssueVmError extends Error {
  readonly code: "retention" | "lost" | "timeout" | "failed";

  constructor(code: BoatIssueVmError["code"], message: string) {
    super(message);
    this.name = "BoatIssueVmError";
    this.code = code;
  }
}

export class WakeCheckError extends BoatIssueVmError {
  constructor(message: string, cause?: unknown) {
    super("failed", message);
    this.cause = cause;
  }
}
