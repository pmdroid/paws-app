import { createHash } from "node:crypto";
import { z } from "zod";
import { createServer } from "node:net";
import { loadEnv, GITHUB_APP_RECORD, type EnvSource } from "../config";
import {
  readSetting,
  githubConnectionSteps,
  listWorkspaceIds,
  readSecretSteps,
  replaceSetting,
  updateSetting,
  ensureIssueSourceInstallSteps,
  issueSourceInstallSteps,
  issueSourceInstallsSteps,
  type Db,
} from "../db";
import { isLocalNetworkIp, isPrivateAddress } from "../network";
import { readBody, send } from "../http-contract";
import { journalCaught } from "../journal";
import { SETUP_PROVIDERS } from "../plugins";
import { bindingName } from "../plugin-settings";
import { networkContracts, savedNetwork } from "./network-setup/http-contracts";
import type { WebhookReceivers } from "./webhook-server";
import { inspectNetwork } from "./network-inspect";
import { inspectRunnerHost } from "./runner-preflight";

const KEY = "network-onboarding.v1";
const PORT = 8790;
const { tracker } = SETUP_PROVIDERS;
const HOST = "/webhooks/github";
type Network = z.infer<typeof savedNetwork>;
const initial = (workspaceId: string): Network => ({
  workspaceId,
  revision: 0,
  deliveryRevision: 0,
  runner: null,
  delivery: null,
});

function origin(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.href !== url.origin + "/" ||
    isPrivateAddress(url.hostname) ||
    isLocalNetworkIp(url.hostname) ||
    url.hostname.endsWith(".localhost")
  )
    return null;
  return url.origin;
}

async function available(host: string, port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = createServer();
    socket.once("error", () => resolve(false));
    socket.listen({ host, port, exclusive: true }, () => socket.close(() => resolve(true)));
  });
}

function validateShape(next: Network, dashboard: string) {
  const { delivery, runner } = next;
  if (
    runner &&
    (!isLocalNetworkIp(runner.address) || !origin(runner.url) || origin(runner.url) === dashboard)
  )
    return "Use an installed HTTPS certificate, an internal HTTPS origin and a private interface address.";
  if (
    delivery &&
    (!origin(delivery.origin) ||
      origin(delivery.origin) === dashboard ||
      origin(delivery.origin) === origin(runner?.url ?? "") ||
      (!delivery.host && !delivery.tracker))
  )
    return "Choose at least one receiver and use a separate public HTTPS origin without a path.";
  return null;
}

export async function createNetworkSetup(options: {
  store: Db;
  deployment: EnvSource;
  shared: boolean;
  validate: (source: EnvSource) => void;
  run?: Parameters<typeof inspectNetwork>[0];
  canListen?: typeof available;
}) {
  const { store, deployment, shared, validate, run, canListen = available } = options;
  const base = loadEnv(deployment);
  const locked = (...names: string[]) => shared || names.some((name) => !!deployment[name]?.trim());
  const webhookManaged = locked("PAWS_WEBHOOK_URL", "PAWS_WEBHOOK_PORT", "PAWS_WEBHOOKS");
  const runnerManaged = locked(
    "PAWS_RUNNER_ENROLLMENT_HOST",
    "PAWS_RUNNER_ENROLLMENT_URL",
    "PAWS_RUNNER_ENROLLMENT_PORT",
    "PAWS_EXECUTION",
  );
  const parse = (value: string | null, workspace: string) =>
    value ? savedNetwork.parse(JSON.parse(value)) : initial(workspace);
  const started = parse(await readSetting(store, KEY), "");
  const effective = (saved: Network): EnvSource => ({
    ...deployment,
    ...(!webhookManaged && saved.delivery
      ? { PAWS_WEBHOOK_URL: origin(saved.delivery.origin)!, PAWS_WEBHOOK_PORT: String(PORT) }
      : {}),
    ...(!runnerManaged && saved.runner
      ? {
          PAWS_RUNNER_ENROLLMENT_HOST: saved.runner.address,
          PAWS_RUNNER_ENROLLMENT_URL: origin(saved.runner.url)!,
          PAWS_RUNNER_ENROLLMENT_PORT: "8789",
        }
      : {}),
  });
  let source = deployment;
  let problem: string | null = null;
  const managedListener = !webhookManaged && started.delivery !== null;

  /* Invariant: A saved change may no longer fit the deployment at reboot. Keep the operator's private entry point usable. */
  if (managedListener || (!runnerManaged && started.runner)) {
    try {
      if (validateShape(started, base.publicUrl ?? "")) throw new Error("Invalid saved endpoints.");
      if (managedListener && started.delivery?.method === "funnel") {
        const probe = await inspectNetwork(run);
        if (
          !probe.name ||
          origin(started.delivery.origin) !== "https://" + probe.name ||
          probe.funnel === "occupied" ||
          probe.funnel === "unknown"
        )
          throw new Error("Funnel configuration changed.");
      }
      const candidate = effective(started);
      validate(candidate);
      if (managedListener && (base.port === PORT || !(await canListen("127.0.0.1", PORT))))
        throw new Error("Webhook port unavailable.");
      if (!runnerManaged && started.runner && !(await canListen(started.runner.address, 8789)))
        throw new Error("Runner port unavailable.");
      source = candidate;
    } catch {
      problem =
        "The saved endpoints could not start. Check the certificate, network, host name and ports, then restart.";
    }
  }
  const active = problem || !managedListener ? null : started.delivery;
  const paths: string[] = [];
  if (active?.host) paths.push(HOST);
  if (active?.tracker) {
    const install = await store.run((q) =>
      issueSourceInstallSteps(q, started.workspaceId, tracker.name),
    );
    if (install) paths.push("/webhooks/issues/" + install.instance);
  }
  // Security: An explicitly disabled listener never falls back to an older public dashboard address.
  const external =
    (!webhookManaged && started.deliveryRevision > 0) ||
    ["0", "false"].includes(deployment.PAWS_WEBHOOKS?.trim() ?? "")
      ? null
      : deployment.PAWS_WEBHOOK_URL?.trim() ||
        (deployment.PAWS_PUBLIC_DASHBOARD === "1" ? base.publicUrl : null) ||
        null;
  let externalEnabled = !!external;
  const dedicated = !!deployment.PAWS_WEBHOOK_PORT?.trim();
  const evidenceKey = (workspaceId: string, path: string) =>
    KEY + ".delivery." + JSON.stringify([workspaceId, path]);
  const stamp = async (workspaceId: string, path: string, receivedAt = Date.now()) =>
    store.run(function* (q) {
      const app = path === HOST;
      const name = app
        ? GITHUB_APP_RECORD
        : bindingName(workspaceId, tracker.id, "webhookSecret", tracker.name + "-webhook-secret");
      const credential = yield* readSecretSteps(q, name);
      if (!credential?.value || credential.updatedAt > receivedAt) return null;
      const version = credential.version;
      const install = app ? null : yield* issueSourceInstallSteps(q, workspaceId, tracker.name);
      if (
        !app &&
        (!install ||
          install.state !== "connected" ||
          path !== "/webhooks/issues/" + install.instance ||
          !install.connectedAt ||
          install.connectedAt > receivedAt)
      )
        return null;
      const connection = app ? yield* githubConnectionSteps(q, workspaceId) : null;
      return JSON.stringify([
        active?.origin ?? external,
        active ? PORT : (deployment.PAWS_WEBHOOK_PORT ?? null),
        connection?.installation_id,
        connection?.generation,
        started.deliveryRevision,
        path,
        version,
        install?.connectedAt,
      ]);
    });
  const evidence = z.object({ stamp: z.string(), at: z.number(), last: z.string() });
  async function verified(workspaceId: string, path: string) {
    const value = await readSetting(store, evidenceKey(workspaceId, path));
    if (!value) return null;
    const record = evidence.parse(JSON.parse(value));
    return record.stamp === (await stamp(workspaceId, path)) ? record.at : null;
  }

  async function recordDelivery(
    workspaceId: string,
    path: string,
    receivedAt: number,
    deliveryId: string,
  ) {
    const current = await stamp(workspaceId, path, receivedAt);
    if (!current) return;
    const last = createHash("sha256").update(deliveryId).digest("hex");
    await updateSetting(store, evidenceKey(workspaceId, path), (before) => {
      if (before) {
        const record = evidence.parse(JSON.parse(before));
        if (record.last === last || record.at > receivedAt) return before;
      }
      return JSON.stringify({ stamp: current, at: receivedAt, last });
    });
  }

  /* Security: A dashboard delivery cannot vouch for a separately configured tunnel, even when the app key is shared. */
  function watch(
    receivers: WebhookReceivers,
    listener: "dashboard" | "dedicated",
  ): WebhookReceivers {
    const { codeHost, issueIntake } = receivers;
    if (!external || dedicated !== (listener === "dedicated")) return receivers;
    const watched: WebhookReceivers = !issueIntake
      ? receivers
      : {
          ...receivers,
          issueIntake: {
            async handleWebhook(instance, request) {
              const receivedAt = Date.now();
              const result = await issueIntake.handleWebhook(instance, request);
              const deliveryId = request.headers.get(tracker.name + "-delivery");
              if (
                result.ok &&
                externalEnabled &&
                deliveryId &&
                (instance === tracker.name || instance.startsWith(tracker.name + "-"))
              ) {
                try {
                  const connected = await store.run((q) =>
                    issueSourceInstallsSteps(q, null, tracker.name),
                  );
                  const install = connected.find((row) => row.instance === instance);
                  if (install)
                    await recordDelivery(
                      install.workspaceId,
                      "/webhooks/issues/" + instance,
                      receivedAt,
                      deliveryId,
                    );
                } catch (error) {
                  journalCaught(error, "networkSetup.trackerReceipt", null);
                }
              }
              return result;
            },
          },
        };
    if (!codeHost?.inbox) return watched;
    return {
      ...watched,
      codeHost: {
        ...codeHost,
        inbox: {
          ...codeHost.inbox,
          async confirmed(connection, deliveryId, receivedAt) {
            if (!externalEnabled) return;
            if (connection) {
              const target = (await codeHost.context.connections.list()).find(
                (row) => row.id === connection,
              );
              if (target) await recordDelivery(target.workspaceId, HOST, receivedAt, deliveryId);
              return;
            }
            // Security: An installation-less ping is only attributable on a single-workspace installation.
            if (shared) return;
            const workspaces = await listWorkspaceIds(store);
            if (workspaces.length === 1)
              await recordDelivery(workspaces[0]!, HOST, receivedAt, deliveryId);
          },
        },
      },
    };
  }

  let online = active !== null;
  const policy =
    !webhookManaged && started.deliveryRevision > 0
      ? {
          tracker: !!active?.tracker,
          permits: (path: string) => online && paths.includes(path),
          async received(path: string, receivedAt: number, deliveryId: string | null) {
            if (!online || !paths.includes(path) || !deliveryId) return;
            await recordDelivery(started.workspaceId, path, receivedAt, deliveryId);
          },
          failed() {
            online = false;
            problem = "The webhook listener could not start. Free port 8790 and restart Paws.";
          },
        }
      : undefined;
  const handler = async (
    request: Request,
    workspaceId: string,
    personal: boolean,
    dynamicRunner: string | null,
  ) => {
    const url = new URL(request.url);
    const dashboard = base.publicUrl ? new URL(base.publicUrl).origin : url.origin;
    const original = await readSetting(store, KEY);
    let state = parse(original, workspaceId);
    const { read, save } = networkContracts;
    if (state.workspaceId !== workspaceId)
      return send(read, 403, { error: "This installation belongs to another workspace." });
    const write = request.method === "PUT";
    if (write) {
      const input = await readBody(save, request, 4096).catch(() => null);
      if (!input) return send(save, 400, { error: "Check the network fields." });
      if (state.revision !== input.expectedRevision)
        return send(save, 409, { error: "Network settings changed. Reload and try again." });
      const { change } = input;
      if (change.kind === "runner" ? runnerManaged : webhookManaged)
        return send(save, 403, { error: "The deployment manages this setting." });
      const next: Network = {
        ...state,
        revision: state.revision + 1,
        deliveryRevision: state.deliveryRevision + (change.kind === "delivery" ? 1 : 0),
        ...(change.kind === "runner" ? { runner: change.runner } : { delivery: change.delivery }),
      };
      const reason = validateShape(next, dashboard);
      if (reason) return send(save, 400, { error: reason });
      if (change.kind === "delivery" && change.delivery) {
        if (base.port === PORT || (!online && !(await canListen("127.0.0.1", PORT))))
          return send(save, 409, {
            error: "Port 8790 is occupied. Free it before enabling delivery.",
          });
        if (change.delivery.method === "funnel") {
          const probe = await inspectNetwork(run);
          if (
            !probe.name ||
            origin(change.delivery.origin) !== "https://" + probe.name ||
            probe.funnel === "occupied" ||
            probe.funnel === "unknown" ||
            (probe.funnel === "mapped" && active?.method !== "funnel")
          )
            return send(save, 409, {
              error: "Check the current host and existing public routes before configuring Funnel.",
            });
        }
      }
      if (
        change.kind === "runner" &&
        change.runner &&
        change.runner.address !== started.runner?.address &&
        !(await canListen(change.runner.address, 8789))
      )
        return send(save, 409, {
          error: "This host cannot listen on that interface and port 8789.",
        });
      try {
        validate(effective(next));
      } catch {
        return send(save, 400, {
          error: "The installed TLS certificate or deployment cannot serve these settings.",
        });
      }
      if (next.delivery?.tracker)
        await store.transaction((q) =>
          ensureIssueSourceInstallSteps(q, { workspaceId, source: tracker.name, now: Date.now() }),
        );
      if (!(await replaceSetting(store, KEY, original, JSON.stringify(next))))
        return send(save, 409, { error: "Network settings changed. Reload and try again." });
      state = next;
      // Security: A removal takes effect immediately. A new address is enabled only after restarting.
      if (change.kind === "delivery") {
        online = false;
        externalEnabled = false;
      }
    } else if (request.method !== "GET") return send(read, 405, { error: "Method not allowed." });
    const currentRoutes = online ? paths : externalEnabled ? [HOST] : [];
    if (externalEnabled) {
      const install = await store.run((q) => issueSourceInstallSteps(q, workspaceId, tracker.name));
      if (install) currentRoutes.push("/webhooks/issues/" + install.instance);
    }
    const routes = await Promise.all(
      currentRoutes.map(async (path) => ({ path, verifiedAt: await verified(workspaceId, path) })),
    );
    return send(write ? save : read, 200, {
      revision: state.revision,
      runner: state.runner,
      delivery: state.delivery,
      dashboard,
      personal,
      advanced: !!deployment.PAWS_TLS_CERT_PATH && !!deployment.PAWS_TLS_KEY_PATH,
      trust: deployment.PAWS_RUNNER_CA_PATH ? "Installed CA" : "System roots",
      activeRunner: source.PAWS_RUNNER_ENROLLMENT_URL ?? dynamicRunner,
      activeWebhook: externalEnabled ? external : online ? (active?.origin ?? null) : null,
      webhookPort: source.PAWS_WEBHOOK_PORT ? Number(source.PAWS_WEBHOOK_PORT) : null,
      runnerManaged,
      webhookManaged,
      restart: started.revision !== state.revision,
      problem,
      networkLabel: "Tailscale",
      ...(!write && url.searchParams.get("host") === "1" ? { host: inspectRunnerHost() } : {}),
      routes,
      ...(url.searchParams.get("probe") === "1" && !write
        ? { probe: await inspectNetwork(run) }
        : {}),
    });
  };
  return {
    source,
    policy,
    watch,
    verifyHostDelivery: async (workspaceId: string) =>
      (externalEnabled || (started.workspaceId === workspaceId && !!policy?.permits(HOST))) &&
      (await verified(workspaceId, HOST)) !== null,
    handler: async (...args: Parameters<typeof handler>) => {
      try {
        return await handler(...args);
      } catch (error) {
        journalCaught(error, "networkSetup.request", null);
        return send(networkContracts.read, 503, {
          error: "Cannot check the current network settings.",
        });
      }
    },
  };
}
