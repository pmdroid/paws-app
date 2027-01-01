import { isBootstrapError, isProvisioningError } from "../provisioning";

export class IssueVmLifecycleError extends Error {
  readonly code: "retention" | "lost" | "timeout" | "failed";

  constructor(code: IssueVmLifecycleError["code"], message: string) {
    super(message);
    this.name = "IssueVmLifecycleError";
    this.code = code;
  }
}

export const isVmTimeout = (error: unknown): boolean =>
  (isBootstrapError(error) && error.timedOut) ||
  ((error instanceof IssueVmLifecycleError || isProvisioningError(error)) &&
    error.code === "timeout") ||
  (error instanceof Error && error.cause !== undefined && isVmTimeout(error.cause));

export class WakeCheckError extends IssueVmLifecycleError {
  constructor(message: string, cause?: unknown) {
    super("failed", message);
    this.cause = cause;
  }
}
