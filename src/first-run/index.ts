import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { loadEnv, type EnvSource } from "../config";
import { createBodyReader } from "../webhook-body";
import { draft, freshHome, LINK, readProfile, saveProfile, type Profile } from "./profile";
import { bootstrapPage, bootstrapAsset } from "./page";
export { deploymentSettings, seedPreset } from "./profile";

const LIFETIME = 15 * 60 * 1000;
const validate = z.strictObject({ expectedRevision: z.int(), settings: draft });
const apply = z.strictObject({
  expectedRevision: z.int(),
  operationId: z.uuid(),
  proof: z.uuid().optional(),
});
const exchange = z.strictObject({ capability: z.string() });
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers });
}

export function pendingLink(home: string) {
  try {
    const candidate = JSON.parse(readFileSync(join(home, LINK), "utf8")) as {
      expiresAt: number;
      url: string;
    };
    if (Date.now() >= candidate.expiresAt) throw new Error("Restart setup for a fresh link.");
    return candidate.url;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/* Invariant: The listener owns no database or plugin host. Only a validated, single-use draft can let normal startup continue. */
export function startFirstRun(
  source: EnvSource,
  scope: "personal" | "team" | "both",
  now: () => number = Date.now,
) {
  const { home, port } = freshHome(source);
  const modes = scope === "both" ? ["local", "team"] : scope === "personal" ? ["local"] : ["team"];
  const approved = Promise.withResolvers<Profile>();
  const expiresAt = now() + LIFETIME;
  let capability: string | null = crypto.randomUUID() + crypto.randomUUID();
  const csrf = crypto.randomUUID();
  const session = crypto.randomUUID() + crypto.randomUUID();
  const read = createBodyReader({ slots: 2 });
  let revision = 1;
  let proposal: Profile | null = null;
  let phase: "waiting" | "validated" | "starting" | "applied" | "failed" = "waiting";
  let destination: string | null = null;
  const deny = () => json({ error: "Reopen your private setup link." }, 403);
  const conflict = () => json({ error: "Setup has changed. Refresh to continue." }, 409);
  let proof = crypto.randomUUID();
  let probe: ReturnType<typeof Bun.serve> | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: port === 65535 ? 65534 : port + 1,
    maxRequestBodySize: 4096,
    async fetch(request, current): Promise<Response> {
      const url = new URL(request.url);
      const origin = current.url.origin;
      const { method, headers: incoming } = request;
      if (
        current.requestIP(request)?.address !== "127.0.0.1" ||
        url.origin !== origin ||
        incoming.get("host") !== current.url.host ||
        url.search ||
        [...incoming.keys()].some(
          (name) =>
            name === "forwarded" ||
            name.startsWith("x-forwarded-") ||
            name.startsWith("tailscale-"),
        )
      )
        return deny();
      if (now() >= expiresAt) return deny();
      const path = url.pathname;
      if (method === "GET" && path === "/bootstrap") return bootstrapPage();
      if (method === "GET" && path.startsWith("/bootstrap/assets/")) return bootstrapAsset(path);
      if (incoming.get("sec-fetch-site") !== "same-origin") return deny();
      const writing = method === "POST";
      if (
        writing &&
        (incoming.get("origin") !== origin || incoming.get("content-type") !== "application/json")
      )
        return deny();
      let body: unknown;
      if (writing) {
        const raw = await read(request, 4096);
        if (raw instanceof Response) return raw;
        try {
          body = JSON.parse(raw.toString());
        } catch {
          return json({ error: "Invalid setup request." }, 400);
        }
      }
      if (now() >= expiresAt) return deny();
      if (writing && path === "/bootstrap/exchange") {
        if (!capability || exchange.safeParse(body).data?.capability !== capability) return deny();
        capability = null;
        rmSync(join(home, LINK), { force: true });
        const response = json({ ready: true });
        response.headers.set(
          "set-cookie",
          "paws-first=" + session + "; Path=/bootstrap; HttpOnly; SameSite=Strict; Max-Age=900",
        );
        return response;
      }
      if (
        capability ||
        !incoming
          .get("cookie")
          ?.split(/;\s*/)
          .includes("paws-first=" + session)
      )
        return deny();
      if (writing && incoming.get("x-paws-csrf") !== csrf) return deny();
      if (method === "GET" && path === "/bootstrap/status")
        return json({
          phase,
          revision,
          modes,
          operationId: proposal?.operationId,
          settings: proposal?.settings,
          port,
          csrf,
        });
      if (
        method === "GET" &&
        proposal &&
        path === "/bootstrap/operations/" + proposal.operationId
      ) {
        if (phase === "applied") setTimeout(stop, 250);
        return json({ phase, destination });
      }
      if (writing && path === "/bootstrap/validate") {
        if (phase !== "waiting" && phase !== "validated") return conflict();
        const parsed = validate.safeParse(body);
        if (!parsed.success || !modes.includes(parsed.data.settings.access))
          return json({ error: "Check the access mode and HTTPS dashboard origin." }, 400);
        if (parsed.data.expectedRevision !== revision) return conflict();
        if (!probe) {
          try {
            probe = Bun.serve({
              hostname: "127.0.0.1",
              port,
              fetch(inbound) {
                const access = proposal?.settings;
                if (
                  inbound.method !== "GET" ||
                  new URL(inbound.url).pathname !== "/.well-known/paws-setup" ||
                  access?.access !== "team" ||
                  inbound.headers.get("host") !== new URL(access.origin).host ||
                  inbound.headers.get("origin") !== origin
                )
                  return deny();
                return new Response(proof, {
                  headers: { ...headers, "access-control-allow-origin": origin },
                });
              },
            });
          } catch {
            return json(
              { error: "The dashboard port is in use. Stop the other service before setup." },
              409,
            );
          }
        }
        proof = crypto.randomUUID();
        proposal = { version: 1, operationId: crypto.randomUUID(), settings: parsed.data.settings };
        revision++;
        phase = "validated";
        return json({ revision, operationId: proposal.operationId, settings: proposal.settings });
      }
      if (writing && path === "/bootstrap/apply") {
        const change = apply.safeParse(body).data;
        if (
          !proposal ||
          !change ||
          change.operationId !== proposal.operationId ||
          change.expectedRevision !== revision
        )
          return conflict();
        if (phase === "validated") {
          if (proposal.settings.access === "team" && change.proof !== proof)
            return json({ error: "Check the HTTPS proxy and try again." }, 400);
          try {
            saveProfile(source, proposal);
          } catch {
            return conflict();
          }
          phase = "starting";
          await probe?.stop(true);
          approved.resolve(proposal);
        }
        return json({ phase, operationId: proposal.operationId }, 202);
      }
      return json({ error: "Unknown setup operation." }, 404);
    },
    error: () => json({ error: "Setup failed. Check the installation." }, 500),
  });
  const url = server.url.origin + "/bootstrap#" + capability;
  const timeout = setTimeout(() => {
    stop();
    approved.reject(new Error("Setup expired. Restart setup to get a fresh link."));
  }, LIFETIME);
  function stop() {
    clearTimeout(timeout);
    if (capability) rmSync(join(home, LINK), { force: true });
    void probe?.stop(true).catch(() => console.error("Could not stop the setup probe."));
    void server.stop(true).catch(() => console.error("Could not stop the setup server."));
  }
  try {
    rmSync(join(home, LINK), { force: true });
    writeFileSync(join(home, LINK), JSON.stringify({ url, expiresAt }), {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    stop();
    throw error;
  }
  return {
    url,
    stop,
    approved: approved.promise,
    ready: (target: string) => {
      phase = "applied";
      destination = target;
    },
    failed: () => {
      phase = "failed";
    },
    forward:
      "ssh -L " +
      server.port +
      ":127.0.0.1:" +
      server.port +
      " -L " +
      port +
      ":127.0.0.1:" +
      port +
      " <server>",
  };
}

export async function browserSetup(source: EnvSource, requested: boolean) {
  const scope = source.PAWS_BROWSER_SETUP ?? (requested ? "both" : null);
  if (!scope) return;
  if (scope !== "both" && scope !== "personal" && scope !== "team")
    throw new Error("Invalid Paws setup mode.");
  if (process.getuid?.() === 0)
    throw new Error("Start browser setup under the account that will run Paws.");
  if (readProfile(loadEnv(source).home)) return;
  const listener = startFirstRun(source, scope);
  console.log("Private setup expires in 15 minutes. For remote access use " + listener.forward);
  console.log(process.stdout.isTTY ? listener.url : "Run paws setup-link as the service owner.");
  const selected = await listener.approved;
  return { listener, selected };
}
