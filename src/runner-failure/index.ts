import { CommitAttributionRejected, usageLimitCause } from "../core";
import { journalCaught } from "../journal";
import { ZodError } from "zod";
import { RunnerRequestError, RunnerTransportError } from "../runner-daemon";
import type { RunnerResult } from "../runner-protocol";

export const RUNNER_FAILURE =
  "Runner command failed. Check the service identity, configuration and enrollment.";

export const CAUSE_LIMIT = 300;

export class RunnerCliFailure extends Error {
  constructor(
    readonly kind: "config" | "token" | "identity" | "usage",
    message: string,
  ) {
    super(message);
    this.name = "RunnerCliFailure";
  }
}

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NONAME", "EAI_NODATA"]);
const UNREACHABLE_CODES = new Set([
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "EPIPE",
  "ECONNABORTED",
]);
const TLS_CODE =
  /^(ERR_SSL_|ERR_TLS_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH|ERR_OSSL_)|_CERT/;
const CONFIG_KEYS = new Set(["controlPlaneUrl", "serverCa", "conversationConcurrency"]);
/* Security: A fixed English sentence: letters, spaces and light punctuation only. Messages that
 * carry data (paths, URLs, numbers, quoted values, tokens with digits or `_`) do not match and
 * are reduced to their error class.
 */
const PLAIN_SENTENCE = /^[A-Z][A-Za-z ,.'()-]{0,199}$/;

function hostName(host: string): string {
  return host.slice(0, host.lastIndexOf(":"));
}

function transportCause(error: RunnerTransportError): string {
  const code = error.code;
  if (code && DNS_CODES.has(code))
    return `DNS lookup failed for ${hostName(error.host)} (${code}).`;
  if (code === "ECONNREFUSED") return `Connection refused by ${error.host}.`;
  if (code === "ETIMEDOUT") return `Connection to ${error.host} timed out.`;
  if (code && UNREACHABLE_CODES.has(code)) return `Could not reach ${error.host} (${code}).`;
  if (code && TLS_CODE.test(code))
    return `TLS or certificate verification failed for ${error.host} (${code}).`;
  return `Request to ${error.host} failed (${code ?? "no error code"}).`;
}

function requestCause(error: RunnerRequestError): string {
  const path =
    error.path !== undefined && /^\/[A-Za-z0-9/_.-]{0,200}$/.test(error.path)
      ? ` from ${error.path}`
      : "";
  if (error.path === "/api/runner-enrollments" && error.status === 401)
    return `The enrollment token is invalid, expired or already used (HTTP 401${path}).`;
  if (error.path === "/api/runner-enrollments" && error.status === 404)
    return `Paws does not accept runner enrollments at this URL (HTTP 404${path}).`;
  const reason =
    error.reason !== undefined && PLAIN_SENTENCE.test(error.reason)
      ? ` ${error.reason.replace(/\.?$/, ".")}`
      : "";
  return `Paws answered HTTP ${error.status}${path}.${reason}`;
}

function zodCause(error: ZodError): string {
  const fields = [
    ...new Set(
      error.issues
        .map((issue) => issue.path[0])
        .filter((key): key is string => typeof key === "string" && CONFIG_KEYS.has(key)),
    ),
  ];
  return fields.length > 0
    ? `Validation failed for ${fields.join(", ")} (ZodError).`
    : "Validation failed (ZodError).";
}

function errorClass(error: unknown): string {
  return error instanceof Error && /^[A-Z][A-Za-z]{0,40}(Error|Exception)$/.test(error.name)
    ? error.name
    : "Error";
}

function agentCause(failure: NonNullable<RunnerResult["agentFailure"]>): string {
  switch (failure.kind) {
    case "usage_limit":
      return usageLimitCause(failure.resetsAt ?? null);
    case "signed_out":
      return "the agent is not signed in.";
    case "provider":
    case "unknown":
      return "api_error: temporary provider failure.";
    case "model_missing":
      return "the agent's account can't use this model.";
    case "model_not_listed":
      return `Agent does not advertise model ${failure.model}.`;
    case "context_too_long":
      return "the session is too long for the agent's model.";
    case "refusal":
      return "the agent's provider refused this request.";
    default:
      return failure satisfies never;
  }
}

export function describeRunnerFailure(
  error: unknown,
  secrets: readonly string[] = [],
  preserveMessage = false,
  agentFailure?: RunnerResult["agentFailure"],
): string {
  let cause: string;
  if (error instanceof CommitAttributionRejected) cause = "Commit attribution rejected.";
  else if (preserveMessage && error instanceof Error) {
    const abort =
      /\bturn aborted: (interrupted|cancelled|canceled|timeout|timed out)(?![\w-])/i.exec(
        error.message,
      );
    const exit = /\b(?:exit(?:ed)?(?: with)?(?: code)?|exit code)[: ]+(-?\d{1,3})(?!\d)/i.exec(
      error.message,
    );
    cause = agentFailure
      ? agentCause(agentFailure)
      : abort
        ? `turn aborted: ${abort[1]!.toLowerCase()}`
        : exit
          ? `agent exited with code ${exit[1]}`
          : [
                "Runner response exceeds size limit",
                "ACP process cleanup could not be verified",
              ].includes(error.message)
            ? error.message
            : "Error.";
  } else if (error instanceof RunnerCliFailure) cause = error.message;
  else if (error instanceof RunnerTransportError) cause = transportCause(error);
  else if (error instanceof RunnerRequestError) cause = requestCause(error);
  else if (error instanceof ZodError) cause = zodCause(error);
  else if (error instanceof Error && error.name === "Error" && PLAIN_SENTENCE.test(error.message))
    cause = error.message;
  else cause = `${errorClass(error)}.`;
  if (secrets.some((secret) => secret.length > 0 && cause.includes(secret))) cause = "Error.";
  return cause.slice(0, CAUSE_LIMIT);
}

export function runnerFailureLine(error: unknown, secrets: readonly string[] = []): string {
  return `${RUNNER_FAILURE} Cause: ${describeRunnerFailure(error, secrets)}`;
}

export function journalRunnerFailure(
  caught: unknown,
  secrets: readonly string[],
  write: (line: string) => void,
): void {
  journalCaught(
    runnerFailureLine(caught, secrets),
    "runner-cli.runRunnerCli",
    null,
    undefined,
    write,
  );
}
