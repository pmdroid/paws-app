import type { ConnectedApp } from "../../../src/plugins/api";

export function createHootApp(): ConnectedApp {
  return {
    definition: {
      name: "hoot",
      kind: "connected-app",
      apiVersion: 1,
      implementationVersion: "0.1.1",
      needs: [],
    },
    setup: {
      route: "/api/integrations/hoot/v1",
      configurationHelp:
        "Set PAWS_HOOT_TOKEN_SHA256, PAWS_HOOT_WORKSPACE_ID, PAWS_PUBLIC_URL and PAWS_HOOT_CALLBACK_URL together. Use HTTPS and the exact /auth/paws/callback address. Restart Paws after changing the environment.",
      webhook: {
        invite: "Paste a one-time token into Hoot under Connections → Paws.",
        issued: "Paste it into Hoot under Connections → Paws.",
      },
      revocationHelp:
        "Paws could not confirm every revocation. Remove Hoot from the authorized apps in your previous issue tracker.",
    },
    async handle({ method, path, body }, host) {
      if (method === "GET") {
        if (path === "/connection") return Response.json({ ok: true, creates: "paws_work" });
        if (path === "/links/current")
          return (await host.member())
            ? Response.json({ valid: true })
            : Response.json({ error: "Link Hoot to Paws again." }, { status: 401 });
        if (path.startsWith("/work/")) return host.status(path.slice("/work/".length));
      }
      if (method === "POST" && path === "/work") {
        if (!(await host.member()))
          return Response.json({ error: "A linked Paws account is required." }, { status: 401 });
        return host.start(body);
      }
      return Response.json({ error: "Method not allowed." }, { status: 405 });
    },
  };
}
