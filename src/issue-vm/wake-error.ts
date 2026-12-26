export class IssueVmLifecycleError extends Error {
  readonly code: "retention" | "lost" | "timeout" | "failed";

  constructor(code: IssueVmLifecycleError["code"], message: string) {
    super(message);
    this.name = "IssueVmLifecycleError";
    this.code = code;
  }
}

export class WakeCheckError extends IssueVmLifecycleError {
  constructor(message: string, cause?: unknown) {
    super("failed", message);
    this.cause = cause;
  }
}
