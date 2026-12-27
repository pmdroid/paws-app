import type { NetworkPreview, NetworkRunnerHost } from "../../../src/plugins/api";
export function tailscalePreview(runner: NetworkRunnerHost): NetworkPreview {
  const ports = new Map<string, number | null>();
  return {
    async expose(preview) {
      const { service } = preview;
      let port: number | null = null;
      let url: string;
      const status = await runner.run("tailscale", ["status", "--json"]);
      if (status.code !== 0) throw new Error("Tailscale is unavailable.");
      const target = `http://127.0.0.1:${preview.port}`;
      let args: string[];
      if (preview.expose === "service") {
        const suffix = magicDnsSuffix(status.stdout);
        if (!suffix) throw new Error("Tailscale did not report the tailnet name.");
        args = ["serve", `--service=svc:${service}`, "--https=443", target];
        url = `https://${service}.${suffix}${preview.path ?? "/"}`;
      } else {
        const node = (
          JSON.parse(status.stdout) as { Self?: { DNSName?: string } }
        ).Self?.DNSName?.replace(/\.$/, "");
        if (!node || !/^([a-z0-9-]{1,63}\.){2,}ts\.net$/i.test(node))
          throw new Error("Tailscale did not report the VM name.");
        const current = await runner.run("tailscale", ["serve", "status", "--json"]);
        if (current.code !== 0) throw new Error("Cannot list preview ports.");
        const config = JSON.parse(current.stdout) as { TCP?: Record<string, unknown> };
        port = await runner.freePort(preview.slot ?? 1, Object.keys(config.TCP ?? {}).map(Number));
        if (!port) throw new Error("No preview port is free.");
        args = ["serve", "--bg", `--https=${port}`, target];
        url = `https://${node.toLowerCase()}:${port}${preview.path ?? "/"}`;
      }

      const serve = await runner.run("tailscale", args);
      if (serve.code !== 0) throw new Error("Tailscale could not serve the preview.");

      ports.set(service, port);
      return { url };
    },
    async stop(service) {
      const port = ports.get(service);
      if (port === undefined) return;
      ports.delete(service);
      await runner.run(
        "tailscale",
        port ? ["serve", `--https=${port}`, "off"] : ["serve", "clear", `svc:${service}`],
      );
    },
  };
}
function magicDnsSuffix(json: string): string | null {
  try {
    const suffix = (JSON.parse(json) as { MagicDNSSuffix?: unknown }).MagicDNSSuffix;
    return typeof suffix === "string" && /^[A-Za-z0-9.-]+$/.test(suffix)
      ? suffix.replace(/\.$/, "")
      : null;
  } catch {
    return null;
  }
}
