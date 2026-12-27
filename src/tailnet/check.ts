import type { VmProviderCheckState, VmProviderFact } from "../db";
import { isTailscaleApiError, PAWS_RUNNER_TAG, type TailscaleApi } from "./api";

export type TailnetSetupCheck = {
  state: VmProviderCheckState;
  message: string;
  facts: VmProviderFact[];
};

const NEEDED_SCOPES = ["auth_keys", "devices:core"] as const;

/* Why: The check makes a real tagged key, so it proves what a VM join needs. The key never reaches a
 * machine and is deleted at once; Tailscale expires it anyway.
 */
const CHECK_KEY_EXPIRY_SECONDS = 300;

export async function checkTailnetSetup(
  api: TailscaleApi,
  signal?: AbortSignal,
): Promise<TailnetSetupCheck> {
  const facts: VmProviderFact[] = [];
  const add = (name: VmProviderFact["name"], level: VmProviderFact["level"], text: string) =>
    facts.push({ name, level, text });

  let scopes: string[] | null;
  try {
    scopes = await api.scopes(signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    const refused = isTailscaleApiError(error) && error.status !== null;
    const text = refused
      ? "Tailscale refused the OAuth client: it is deleted or the secret is wrong."
      : "Paws could not reach the Tailscale API.";
    add("sign_in", "error", text);
    return { state: refused ? "rejected" : "unreachable", message: text, facts };
  }
  add("sign_in", "ok", "The OAuth client signs in.");

  if (scopes !== null) {
    const missing = NEEDED_SCOPES.filter(
      (scope) =>
        !scopes!.some(
          (given) => given === "all" || given === scope || given === scope.split(":")[0],
        ),
    );
    if (missing.length > 0)
      add(
        "scopes",
        "error",
        `The client lacks ${missing.join(" and ")}. Add it with ${PAWS_RUNNER_TAG}.`,
      );
    else add("scopes", "ok", NEEDED_SCOPES.join(", "));
  }

  let keyWorks = false;
  try {
    const key = await api.createAuthKey(
      {
        tags: [PAWS_RUNNER_TAG],
        expirySeconds: CHECK_KEY_EXPIRY_SECONDS,
        description: "Paws setup check",
        preauthorized: true,
        ephemeral: false,
        reusable: false,
      },
      signal,
    );
    keyWorks = true;
    await api.deleteAuthKey(key.id, signal).catch(() => undefined);
    add("key", "ok", `Makes single-use, pre-approved keys tagged ${PAWS_RUNNER_TAG}.`);
  } catch (error) {
    if (signal?.aborted) throw error;
    add(
      "key",
      "error",
      isTailscaleApiError(error) && error.status !== null
        ? `Can't make a key tagged ${PAWS_RUNNER_TAG}. Give the client the auth_keys scope with that tag, and make sure the policy file lists it under tagOwners.`
        : "Could not reach Tailscale to make a test key.",
    );
  }

  try {
    const devices = await api.listDevices(signal);
    const runners = devices.filter((device) => device.tags.includes(PAWS_RUNNER_TAG)).length;
    add(
      "devices",
      "ok",
      `${runners} ${runners === 1 ? "machine" : "machines"} tagged ${PAWS_RUNNER_TAG}.`,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    add(
      "devices",
      "warn",
      "Can't read devices, so Paws can't remove a deleted VM from the tailnet. Add devices:core.",
    );
  }

  try {
    const policy = await api.policyFile(signal);
    const found = readPolicy(policy);
    add(
      "tag",
      found.owned || keyWorks ? "ok" : "warn",
      found.owned
        ? `${PAWS_RUNNER_TAG} has an owner in the policy file.`
        : `The policy file has no tagOwners entry for ${PAWS_RUNNER_TAG}.`,
    );
    add(
      "rules",
      found.reachesOut ? "ok" : "warn",
      found.reachesOut
        ? `A rule lets ${PAWS_RUNNER_TAG} reach other machines.`
        : `No rule lets ${PAWS_RUNNER_TAG} reach the Paws host. Allow it on ports 8787 and 8788.`,
    );
    add(
      "preview",
      found.reachable ? "ok" : "warn",
      found.reachable
        ? `A rule lets people reach ${PAWS_RUNNER_TAG}, so previews can open.`
        : `No rule lets anyone reach ${PAWS_RUNNER_TAG}, so previews on the VMs won't open.`,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    add("rules", "warn", "Can't read the policy file. Add policy_file:read to check the rules.");
  }

  try {
    const { magicDNS } = await api.dnsPreferences(signal);
    add(
      "magic_dns",
      magicDNS ? "ok" : "warn",
      magicDNS ? "On." : "Off. VMs need MagicDNS to find Paws by its .ts.net name.",
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    add("magic_dns", "warn", "Can't read DNS settings. Add dns:read to check MagicDNS.");
  }

  add(
    "https",
    "ok",
    "Tailscale can't report HTTPS certificates; each VM join tests them when it reaches Paws.",
  );

  const errors = facts.filter((fact) => fact.level === "error").length;
  const warnings = facts.filter((fact) => fact.level === "warn").length;
  if (!keyWorks)
    return {
      state: "rejected",
      message: `The OAuth client can't make keys tagged ${PAWS_RUNNER_TAG}.`,
      facts,
    };
  if (errors + warnings > 0)
    return {
      state: "limited",
      message: `The OAuth client works, with ${errors + warnings} ${errors + warnings === 1 ? "thing" : "things"} to fix.`,
      facts,
    };
  return { state: "working", message: "Tailscale is set up for runner VMs.", facts };
}

type PolicyFacts = { owned: boolean; reachesOut: boolean; reachable: boolean };

/* Why: Read the rules here rather than ask Tailscale to evaluate them, so the check needs only
 * documented reads. It looks for a rule that names the tag (or everyone); it does not prove ports.
 */
export function readPolicy(policy: unknown): PolicyFacts {
  const file = (policy ?? {}) as Record<string, unknown>;
  const owners = (file.tagOwners ?? {}) as Record<string, unknown>;
  const owned = Array.isArray(owners[PAWS_RUNNER_TAG]);
  const rules = [
    ...(Array.isArray(file.acls) ? file.acls : []).filter(
      (rule: Record<string, unknown>) => rule?.action === undefined || rule.action === "accept",
    ),
    ...(Array.isArray(file.grants) ? file.grants : []),
  ] as Record<string, unknown>[];
  const list = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  const fromTag = (src: string) => src === "*" || src === PAWS_RUNNER_TAG;
  const toTag = (dst: string) =>
    dst === "*" ||
    dst.startsWith("*:") ||
    dst === PAWS_RUNNER_TAG ||
    dst.startsWith(`${PAWS_RUNNER_TAG}:`);
  return {
    owned,
    reachesOut: rules.some((rule) => list(rule.src).some(fromTag)),
    reachable: rules.some((rule) => list(rule.dst).some(toTag)),
  };
}
