import type { NetworkComputerHost } from "../plugins";
import { runNetworkCommand } from "../network";
import { isIP } from "node:net";
import { z } from "zod";

const hostStatus = z.object({
  BackendState: z.string(),
  Self: z
    .object({ DNSName: z.string(), TailscaleIPs: z.array(z.string()) })
    .nullable()
    .optional(),
  CurrentTailnet: z.object({ MagicDNSEnabled: z.boolean().optional() }).nullable().optional(),
});
const serveStatus = z.object({
  TCP: z.record(z.string(), z.unknown()).optional(),
  AllowFunnel: z.record(z.string(), z.boolean()).optional(),
  Web: z
    .record(
      z.string(),
      z.object({ Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() })) }),
    )
    .optional(),
});

function inspect(output: string, name: string) {
  const status = serveStatus.parse(JSON.parse(output));
  const origin = name + ":443";
  const web = status.Web?.[origin];
  if (
    web &&
    Object.keys(web.Handlers).length === 1 &&
    web.Handlers["/"]?.Proxy === "http://127.0.0.1:8790" &&
    status.AllowFunnel?.[origin] === true
  )
    return "mapped" as const;
  if (
    status.TCP?.["443"] ||
    Object.keys(status.Web ?? {}).some((site) => site.endsWith(":443")) ||
    status.AllowFunnel?.[origin]
  )
    return "occupied" as const;
  return "free" as const;
}

/* Invariant: The bootstrap probe is available before any network package is installed. Never return peers or raw CLI output. */
export async function inspectNetwork(run: NetworkComputerHost["run"] = runNetworkCommand) {
  const failed = (message: string) => ({
    message,
    name: null,
    address: null,
    funnel: "unknown" as const,
    command: "",
  });
  try {
    const info = await run("tailscale", ["status", "--json"]);
    if (info.code !== 0)
      return failed(
        info.code === 127
          ? "Install Tailscale on the Paws host."
          : "Check that Tailscale is running on the Paws host.",
      );
    const state = hostStatus.parse(JSON.parse(info.stdout));
    if (state.BackendState !== "Running") return failed("Sign in to Tailscale on the Paws host.");
    const name = state.Self?.DNSName.replace(/\.$/, "").toLowerCase();
    if (
      state.CurrentTailnet?.MagicDNSEnabled === false ||
      !name ||
      !/^([a-z0-9-]{1,63}\.){2,}ts\.net$/.test(name)
    )
      return failed("Enable MagicDNS and check this device’s DNS name.");
    const address = state.Self?.TailscaleIPs.find((ip) => isIP(ip));
    if (!address) return failed("The device has no tailnet address.");
    const status = await run("tailscale", ["funnel", "status", "--json"]);
    const funnel = status.code === 0 ? inspect(status.stdout, name) : "unknown";
    return {
      name,
      address,
      funnel,
      command: "tailscale funnel --bg 8790",
      message:
        funnel === "mapped"
          ? "Public mapping detected. Check signed delivery separately."
          : funnel === "occupied"
            ? "Port 443 is in use. Leave the existing route intact."
            : funnel === "free"
              ? "Host connected. Confirm HTTPS and Funnel permissions on the host."
              : "Unable to inspect Funnel routes.",
    };
  } catch {
    return failed("Could not read Tailscale status. Check the host and try again.");
  }
}
