import { sharedInstance, type HostAnswer } from "../core";

export class RepositoryRefusedError extends Error {
  static override [Symbol.hasInstance] = sharedInstance("RepositoryRefusedError");
  override readonly name = "RepositoryRefusedError";
}

export class RepositoryUnavailableError extends Error {
  static override [Symbol.hasInstance] = sharedInstance("RepositoryUnavailableError");
  override readonly name = "RepositoryUnavailableError";
  constructor(
    message: string,
    readonly retryAt?: number,
  ) {
    super(message);
  }

  get retryAfterMs(): number | undefined {
    return this.retryAt === undefined ? undefined : Math.max(0, this.retryAt - Date.now());
  }
}

export function readyValue<T>(answer: HostAnswer<T>): T {
  if (answer.state === "ready") return answer.value;
  if (answer.state === "refused") throw new RepositoryRefusedError(answer.message);
  throw new RepositoryUnavailableError(answer.message, answer.retryAt);
}
