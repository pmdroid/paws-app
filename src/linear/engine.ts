import {
  LINEAR_ENGINE_VERSION,
  linearEngine,
  type LinearEngine,
} from "../../packages/plugin-linear/src/linear";

let current: LinearEngine | null = linearEngine;

/* Invariant: Set once when Paws starts. Without an installed copy, Paws uses its own if it ships one. Says whether this Paws has Linear at all. */
export function useLinearEngine(installed: object | null, bundled = true): boolean {
  current = (installed && linearEngineOf(installed)) ?? (bundled ? linearEngine : null);
  return current !== null;
}

/* Security: A copy that lacks a part or was made for another Paws never runs, so sign-in can't fail halfway. */
export function linearEngineOf(plugin: object): LinearEngine | null {
  const { engine, engineVersion } = plugin as {
    engine?: Record<string, unknown>;
    engineVersion?: unknown;
  };
  if (engineVersion !== LINEAR_ENGINE_VERSION) return null;
  return Object.keys(linearEngine).every((name) => typeof engine?.[name] === "function")
    ? (engine as LinearEngine)
    : null;
}

function use<K extends keyof LinearEngine>(name: K): LinearEngine[K] {
  const call = (...args: unknown[]) => {
    if (current === null) throw new Error("This Paws has no Linear plugin.");
    return (current[name] as (...args: unknown[]) => unknown)(...args);
  };
  return call as LinearEngine[K];
}

export const cacheLinearMemberships = use("cacheLinearMemberships");
export const callerClient = use("callerClient");
export const createLinearAccessReads = use("createLinearAccessReads");
export const createLinearBrowserSignIn = use("createLinearBrowserSignIn");
export const createLinearClient = use("createLinearClient");
export const createLinearFileTransfer = use("createLinearFileTransfer");
export const createLinearInstallAuth = use("createLinearInstallAuth");
export const createLinearIssueDelegation = use("createLinearIssueDelegation");
export const createLinearIssueLifecycle = use("createLinearIssueLifecycle");
export const createLinearLedger = use("createLinearLedger");
export const createLinearMembershipReads = use("createLinearMembershipReads");
export const createLinearProjectIssues = use("createLinearProjectIssues");
export const createLinearSource = use("createLinearSource");
export const createLinearTracker = use("createLinearTracker");
export const defaultCallerClient = use("defaultCallerClient");
export const exchangeLinearCode = use("exchangeLinearCode");
export const linearAuthorizeUrl = use("linearAuthorizeUrl");
export const linearClientSettings = use("linearClientSettings");
export const readLinearInstallation = use("readLinearInstallation");
export const refreshLinearToken = use("refreshLinearToken");
