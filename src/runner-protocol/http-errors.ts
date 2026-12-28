export class RunnerWorkFencedError extends Error {
  override readonly name = "RunnerWorkFencedError";
}

export const SIGN_IN_REFUSED = "Agent sign-in unavailable. Sign in again.";
export const SIGN_IN_RETRY = "Agent sign-in could not be renewed. Retry the run.";
export class ProviderSignInRefused extends RunnerWorkFencedError {
  constructor() {
    super(SIGN_IN_REFUSED);
  }
}
export class ProviderRefreshUnavailable extends Error {
  constructor() {
    super(SIGN_IN_RETRY);
  }
}

const connectionCode =
  /^(ERR_POSTGRES_CONNECTION_(CLOSED|FAILED|REFUSED|TIMEOUT)|ECONN(REFUSED|RESET))$/;
const unavailableSqlstate = /^(57P0[123]|08[0-9A-Z]{3})$/;

export function runnerRequestUnavailable(error: unknown): boolean {
  const seen = new Set<object>();
  for (let current = error; current && typeof current === "object";) {
    if (seen.has(current)) break;
    seen.add(current);
    const { name, code, errno, cause } = current as {
      name?: unknown;
      code?: unknown;
      errno?: unknown;
      cause?: unknown;
    };
    if (name === "AbortError" || name === "TimeoutError") return true;
    if (typeof code === "string" && connectionCode.test(code)) return true;
    const sqlstate = code === "ERR_POSTGRES_SERVER_ERROR" ? errno : code;
    if (typeof sqlstate === "string" && unavailableSqlstate.test(sqlstate)) return true;
    current = cause;
  }
  return false;
}

export function runnerFailureStatus(error: unknown): 403 | 409 | 503 {
  if (error instanceof ProviderRefreshUnavailable) return 503;
  if (error instanceof RunnerWorkFencedError) return 409;
  return runnerRequestUnavailable(error) ? 503 : 403;
}
