import type { ConnectedApp } from "../../api";

export function createHootApp(): ConnectedApp {
  return {
    definition: {
      name: "hoot",
      kind: "connected-app",
      apiVersion: 1,
      implementationVersion: "0.1.0",
      needs: [],
      configSchema: { type: "object", additionalProperties: false },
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
