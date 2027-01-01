import { isIP } from "node:net";
import type { NetworkComputer, NetworkComputerHost } from "../../../src/plugins/api";

type Command = readonly [binary: string, ...args: string[]];

/* Why: A Paws that runs as a service can have a short PATH. The macOS app keeps the command inside itself, and opens its window instead without TAILSCALE_BE_CLI. */
const COMMANDS: readonly Command[] = [
  ["tailscale"],
  ["/usr/bin/tailscale"],
  ["/usr/local/bin/tailscale"],
  ["/opt/homebrew/bin/tailscale"],
  ["/usr/bin/env", "TAILSCALE_BE_CLI=1", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"],
];
const MISSING = 127;
const TIMED_OUT = 124;

const problem = (message: string): NetworkComputer => ({ ok: false, message });

const STATES: Readonly<Record<string, string>> = {
  NeedsLogin: "Tailscale is signed out on this computer. Sign in to it with tailscale up.",
  Stopped: "Tailscale is stopped on this computer. Start it with tailscale up.",
  NeedsMachineAuth: "Tailscale waits for an admin of the tailnet to approve this computer.",
};

/* Security: The status lists other devices of the tailnet, so none of it goes into a message. */
export async function tailscaleComputer({ run }: NetworkComputerHost): Promise<NetworkComputer> {
  for (const [binary, ...args] of COMMANDS) {
    const { code, stdout } = await run(binary, [...args, "status", "--json"]);
    if (code === MISSING) continue;
    if (code === TIMED_OUT) return problem("Tailscale on this computer did not answer in time.");
    if (code !== 0) return problem("Tailscale is not running on this computer. Start it.");
    return read(stdout);
  }
  return problem("Paws can't find Tailscale on this computer. Install it and sign in to it.");
}

function read(output: string): NetworkComputer {
  const status = parse(output);
  if (typeof status?.BackendState !== "string")
    return problem("Tailscale on this computer gave an answer that Paws can't read.");
  if (status.BackendState !== "Running")
    return problem(
      STATES[status.BackendState] ?? "Tailscale on this computer is not connected yet.",
    );
  const self = record(status.Self);
  if (!self?.DNSName || record(status.CurrentTailnet)?.MagicDNSEnabled === false)
    return problem(
      "This computer has no .ts.net name. Turn on MagicDNS in the Tailscale admin console.",
    );
  const name = tailnetName(self.DNSName);
  if (!name) return problem("Tailscale gave this computer a name that doesn't end in .ts.net.");
  const addresses = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
  const ofFamily = (family: number) =>
    addresses.find((ip): ip is string => typeof ip === "string" && isIP(ip) === family);
  const address = ofFamily(4) ?? ofFamily(6);
  if (!address) return problem("Tailscale gave this computer no IP address.");
  return { ok: true, name, address };
}

export function tailnetName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/\.$/, "").toLowerCase();
  return /^([a-z0-9-]{1,63}\.){2,}ts\.net$/.test(name) ? name : null;
}

function parse(output: string) {
  try {
    return record(JSON.parse(output));
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}
