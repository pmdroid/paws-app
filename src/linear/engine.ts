import type { LinearEngine } from "../../packages/plugin-linear/src/linear/engine";
import { LINEAR_ENGINE_VERSION } from "../../packages/plugin-linear/src/linear/engine-version";

let current: LinearEngine | null = null;
const parts = new Set<string>();

/* Invariant: Set once when Paws starts, to the installed Linear package or to null without one. Paws ships none of its own. */
export function useLinearEngine(installed: object | null): void {
  current = installed && linearEngineOf(installed);
}
export const hasLinearEngine = (): boolean => current !== null;

/* Security: A package that lacks a part or was made for another Paws never runs, so sign-in can't fail halfway. */
export function linearEngineOf(plugin: object): LinearEngine | null {
  const { engine, engineVersion } = plugin as {
    engine?: Record<string, unknown>;
    engineVersion?: unknown;
  };
  if (engineVersion !== LINEAR_ENGINE_VERSION) return null;
  return [...parts].every((name) => typeof engine?.[name] === "function")
    ? (engine as LinearEngine)
    : null;
}

function use<K extends keyof LinearEngine>(name: K): LinearEngine[K] {
  parts.add(name);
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
