import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { VmPluginSetupHost } from "../../../src/plugins/api";
import { loadHetznerIssueVmConfig } from "./profile";

const SETUP = "setup";
// Why: Written by the profile picker that this setup replaced; read once so its VMs stay owned.
const PROFILE = "profile";
const IMAGE = "ubuntu-24.04";

const cloudKey = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// Why: A newer copy of this plugin may have saved more. Its servers must stay deletable, so unknown fields are ignored.
const setupSchema = z.object({
  installationId: cloudKey,
  serverType: cloudKey,
  location: cloudKey,
  firewallId: positive.optional(),
  size: z.object({ vcpus: positive, memoryGb: positive, diskGb: positive }),
  architecture: z.enum(["amd64", "arm64"]),
  // Why: Read from Hetzner's price list at each save. Older versions saved what an admin typed.
  serverHourlyUsdMicros: positive,
  primaryIpv4HourlyUsdMicros: positive,
  runnerVersion: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
  runnerSha256: digest,
  placement: z.boolean(),
  tokenPending: z.literal(true).optional(),
});

export type HetznerUiSetup = z.infer<typeof setupSchema>;
export type HetznerEndpoints = Readonly<{ controlPlaneUrl: string; runnerApiUrl: string }>;
type RuntimeConfig = NonNullable<ReturnType<typeof loadHetznerIssueVmConfig>>;

/* Why: Its message is meant for the admin who saved the form, so the settings route shows it
 * instead of a generic failure.
 */
export class HetznerSetupRefused extends Error {
  override name = "HetznerSetupRefused";
}

export type HetznerSetupDeps = Readonly<{
  readToken(): string | null | Promise<string | null>;
  saveToken(token: string): Promise<void>;
  inspect(
    token: string,
    serverType: string,
    location: string,
  ): Promise<Readonly<{ size: HetznerUiSetup["size"]; architecture: "amd64" | "arm64" }>>;
  prices(
    token: string,
    serverType: string,
    location: string,
  ): Promise<Readonly<{ serverHourlyUsdMicros: number; primaryIpv4HourlyUsdMicros: number }>>;
  runnerVersion(): Promise<string | null>;
  runnerSha256(version: string, architecture: "amd64" | "arm64"): Promise<string | null>;
}>;

function fromProfile(raw: string): HetznerUiSetup | null {
  try {
    const { config } = JSON.parse(raw) as { config: unknown };
    const old = loadHetznerIssueVmConfig({ PAWS_HETZNER_ISSUE_VM: JSON.stringify(config) });
    const runnerSha256 = old?.runnerSha256.amd64 ?? old?.runnerSha256.arm64;
    if (!old?.quote || !runnerSha256) return null;
    return {
      installationId: old.installationId,
      serverType: old.serverType,
      location: old.location,
      ...(old.firewallId === undefined ? {} : { firewallId: old.firewallId }),
      size: old.size,
      architecture: old.runnerSha256.amd64 ? "amd64" : "arm64",
      serverHourlyUsdMicros: old.quote.serverHourlyUsdMicros,
      primaryIpv4HourlyUsdMicros: old.quote.primaryIpv4HourlyUsdMicros,
      runnerVersion: old.runnerVersion,
      runnerSha256,
      // Invariant: An old profile also needed a host switch, so it comes back with placement off.
      placement: false,
    };
  } catch {
    return null;
  }
}

function parseSetup(saved: string): HetznerUiSetup | null {
  try {
    return setupSchema.parse(JSON.parse(saved));
  } catch {
    // Why: Settings saved in the dashboard must never stop Paws from starting. An admin can save them again.
    return null;
  }
}

async function readStoredSetup(host: VmPluginSetupHost) {
  const saved = await host.read(SETUP);
  if (saved !== null) return { raw: saved, setup: parseSetup(saved) };
  const profile = await host.read(PROFILE);
  return { raw: null, setup: profile === null ? null : fromProfile(profile) };
}

type FormValues = Record<string, string | boolean | null>;

function formValues(saved: HetznerUiSetup | null): FormValues {
  return {
    location: saved?.location ?? null,
    serverType: saved?.serverType ?? null,
    firewallId: saved?.firewallId === undefined ? "" : String(saved.firewallId),
    placement: saved?.placement ?? false,
    // Why: The form has no such field. A new token changes it, so a page opened before that can't replace the token.
    installationId: saved?.installationId ?? null,
  };
}

/* Why: Builds the same trusted configuration PAWS_HETZNER_ISSUE_VM describes, from what an admin
 * saved in the dashboard and the addresses this Paws already uses for its runners.
 */
function runtimeConfig(
  setup: HetznerUiSetup,
  endpoints: HetznerEndpoints | null,
  accepts: (runnerVersion: string) => boolean,
): RuntimeConfig {
  const config = loadHetznerIssueVmConfig({
    PAWS_HETZNER_ISSUE_VM: JSON.stringify({
      placement: setup.placement && !setup.tokenPending && endpoints !== null,
      serverType: setup.serverType,
      image: IMAGE,
      location: setup.location,
      ...(setup.firewallId === undefined ? {} : { firewallId: setup.firewallId }),
      installationId: setup.installationId,
      size: setup.size,
      runnerVersion: setup.runnerVersion,
      runnerSha256: { [setup.architecture]: setup.runnerSha256 },
      // Why: Cleanup needs no runner endpoints; placement stays off without them.
      controlPlaneUrl: endpoints?.controlPlaneUrl ?? "https://paws.invalid",
      runnerApiUrl: endpoints?.runnerApiUrl ?? "https://paws.invalid",
      quote: {
        currency: "USD",
        location: setup.location,
        serverType: setup.serverType,
        serverHourlyUsdMicros: setup.serverHourlyUsdMicros,
        primaryIpv4HourlyUsdMicros: setup.primaryIpv4HourlyUsdMicros,
        hourlyCeilingUsdMicros: setup.serverHourlyUsdMicros + setup.primaryIpv4HourlyUsdMicros,
        // Why: The admin's price holds until they save another one.
        expiresAt: Number.MAX_SAFE_INTEGER,
      },
    }),
  });
  if (!config) throw new Error("The saved Hetzner settings are not valid.");
  return accepts(config.runnerVersion) ? config : { ...config, placement: false };
}

const OPEN_VM =
  "A Hetzner VM is still open. Wait until Paws has deleted it before changing the token, location, server type or firewall.";
const UNREADABLE = "Paws could not load the saved Hetzner settings.";
const UNREADABLE_OPEN = `${UNREADABLE} A Hetzner VM is still open and costs money. Paws can't delete it or take new settings until it can read the old ones, for example with the plugin version that saved them. You can delete the server in the Hetzner console, but Paws keeps counting its cost.`;

export async function unreadableProblem(host: VmPluginSetupHost) {
  return (await host.hasOpenVms()) ? UNREADABLE_OPEN : `${UNREADABLE} Save them again.`;
}

const CHANGED = "Someone else changed the Hetzner settings. Reload the page and try again.";

function sameTarget(
  left: Pick<HetznerUiSetup, "installationId" | "serverType" | "location" | "firewallId">,
  right: Pick<HetznerUiSetup, "installationId" | "serverType" | "location" | "firewallId">,
) {
  return (
    left.installationId === right.installationId &&
    left.serverType === right.serverType &&
    left.location === right.location &&
    left.firewallId === right.firewallId
  );
}

const PRIVATE_HOST = /\.(?:localhost|local|internal|home|lan)$/i;

function publicOrigin(
  value: string | null,
  privateAddress?: (name: string) => boolean,
): string | null {
  const url = value === null ? null : URL.parse(value);
  return url &&
    url.protocol === "https:" &&
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(url.hostname) &&
    !PRIVATE_HOST.test(url.hostname) &&
    !privateAddress?.(url.hostname)
    ? url.origin
    : null;
}

/* Why: A Hetzner VM boots on the public internet with no private network, so it enrolls only with a Paws
 * whose dashboard and runner listener have public HTTPS names. Returns why not, otherwise.
 */
export function hetznerEndpoints(
  publicUrl: string | null,
  runner: Readonly<{ url: string | null; port: number }> | null,
  privateAddress?: (name: string) => boolean,
): HetznerEndpoints | string {
  const controlPlaneUrl = publicOrigin(publicUrl, privateAddress);
  if (controlPlaneUrl === null)
    return "Hetzner VMs reach Paws over the internet, so Paws needs a public HTTPS address, outside localhost and private networks.";
  if (runner === null)
    return "Hetzner VMs need this Paws to accept runner connections (PAWS_RUNNER_HOST), as every remote runner does.";
  let runnerApiUrl = publicOrigin(runner.url, privateAddress);
  if (runner.url === null) {
    const url = new URL(controlPlaneUrl);
    url.port = String(runner.port);
    runnerApiUrl = url.origin;
  }
  if (runnerApiUrl === null)
    return "Hetzner VMs need the runner address of this Paws to be a public HTTPS name, outside private networks.";
  return { controlPlaneUrl, runnerApiUrl };
}

function withoutQuote<T extends { quote?: unknown }>(profile: T): T {
  const { quote: _ignored, ...rest } = profile;
  return rest as T;
}

export async function openHetznerSetup(
  host: VmPluginSetupHost,
  endpoints: HetznerEndpoints | string,
) {
  const { accepts } = host.runner;
  const profile = loadHetznerIssueVmConfig(
    { PAWS_HETZNER_ISSUE_VM: host.operatorProfile },
    accepts,
  );
  // Why: An operator's profile is priced from Hetzner's price list at start, never from its own quote.
  const legacy = profile && withoutQuote(profile);
  const stored = legacy ? null : await readStoredSetup(host);
  const setup = stored?.setup ?? null;
  const reachable = typeof endpoints === "string" ? null : endpoints;
  const config = legacy ?? (setup ? runtimeConfig(setup, reachable, accepts) : null);
  return {
    /* Why: PAWS_HETZNER_ISSUE_VM keeps working for operators who set it; the dashboard then only
     * installs the first token.
     */
    legacy: legacy !== null,
    config,
    /* Invariant: A process that started before the last save creates no VM. It shares the setting's lock with save(), so a VM is either open before the token changes or never made. */
    current:
      setup === null
        ? undefined
        : (raw: string | null) => {
            const saved = raw === null ? null : parseSetup(raw);
            return saved !== null && sameTarget(saved, setup);
          },
    problem: !setup?.placement
      ? stored?.raw && !setup
        ? await unreadableProblem(host)
        : null
      : typeof endpoints === "string"
        ? endpoints
        : !accepts(setup.runnerVersion)
          ? "The saved runner release is too old. Save the Hetzner settings again to use the current one."
          : null,
    // Why: Reads the store, so the form shows a save made since startup before the restart.
    values: async () => formValues(legacy ? null : (await readStoredSetup(host)).setup),
    async save(
      values: Readonly<Record<string, string | boolean>>,
      deps: HetznerSetupDeps,
      shown?: Readonly<FormValues>,
    ) {
      if (legacy)
        throw new HetznerSetupRefused(
          "This Paws takes its Hetzner settings from PAWS_HETZNER_ISSUE_VM.",
        );
      const { raw, setup: current } = await readStoredSetup(host);
      if (shown && !isDeepStrictEqual(shown, formValues(current)))
        throw new HetznerSetupRefused(CHANGED);
      const text = (id: string) => (typeof values[id] === "string" ? values[id] : undefined);
      const location = text("location") ?? current?.location;
      const serverType = text("serverType") ?? current?.serverType;
      if (!location || !serverType)
        throw new HetznerSetupRefused("Enter the Hetzner location and server type.");
      const firewallText = text("firewallId");
      const firewallId =
        firewallText === undefined
          ? current?.firewallId
          : firewallText === ""
            ? undefined
            : Number(firewallText);
      if (firewallId !== undefined && !(Number.isSafeInteger(firewallId) && firewallId > 0))
        throw new HetznerSetupRefused("Enter the firewall ID as a number, or leave it empty.");
      const placement =
        typeof values.placement === "boolean" ? values.placement : (current?.placement ?? false);
      const newToken = text("token");
      if (current?.tokenPending && !newToken)
        throw new HetznerSetupRefused(
          "The token change was interrupted. Enter the Hetzner Cloud API token again.",
        );
      const savedToken = await deps.readToken();
      const token = newToken ?? savedToken;
      if (!token) throw new HetznerSetupRefused("Enter the Hetzner Cloud API token.");
      const changedToken =
        newToken !== undefined && (newToken !== savedToken || current?.tokenPending)
          ? newToken
          : null;
      const moved =
        current === null ||
        changedToken !== null ||
        current.location !== location ||
        current.serverType !== serverType ||
        current.firewallId !== firewallId;
      /* Invariant: Cleanup of an open allocation uses the account, location, shape and firewall it
       * was created with, so none of them change until Paws has deleted that VM.
       */
      const openVm = raw !== null && current === null ? UNREADABLE_OPEN : OPEN_VM;
      if (moved && (await host.hasOpenVms())) throw new HetznerSetupRefused(openVm);
      if (placement && typeof endpoints === "string") throw new HetznerSetupRefused(endpoints);
      const refused = (error: unknown) => {
        const code = (error as { code?: unknown }).code;
        return new HetznerSetupRefused(
          code === "unauthorized" || code === "no_token"
            ? "Hetzner did not accept the API token."
            : code === "missing" && error instanceof Error
              ? error.message
              : "Paws could not reach Hetzner to check these settings. Try again.",
          { cause: error },
        );
      };
      let shape =
        current && !moved ? { size: current.size, architecture: current.architecture } : null;
      if (shape === null) {
        try {
          shape = await deps.inspect(token, serverType, location);
        } catch (error) {
          throw refused(error);
        }
      }
      let prices: Awaited<ReturnType<HetznerSetupDeps["prices"]>>;
      try {
        prices = await deps.prices(token, serverType, location);
      } catch (error) {
        // Why: Turning new VMs off must work while Hetzner can't be reached. No VM is made at the old price.
        if (!current || moved || placement) throw refused(error);
        prices = current;
      }
      const { serverHourlyUsdMicros, primaryIpv4HourlyUsdMicros } = prices;
      let runner =
        current && !moved && current.architecture === shape.architecture
          ? { version: current.runnerVersion, sha256: current.runnerSha256 }
          : null;
      const wanted = await deps.runnerVersion();
      if (wanted !== null && wanted !== runner?.version) {
        const sha256 = await deps.runnerSha256(wanted, shape.architecture);
        if (sha256 !== null) runner = { version: wanted, sha256 };
      }
      if (runner === null)
        throw new HetznerSetupRefused(
          "Paws could not read the runner release that Hetzner VMs install. Try again.",
        );
      if (placement && !accepts(runner.version))
        throw new HetznerSetupRefused(
          "Paws could not find a current runner release for Hetzner VMs. Try again.",
        );
      const next = setupSchema.parse({
        // Why: A new token can belong to another project, where the managed firewall of the old ID doesn't exist.
        installationId:
          current === null || changedToken !== null
            ? `paws-${randomBytes(8).toString("hex")}`
            : current.installationId,
        serverType,
        location,
        ...(firewallId === undefined ? {} : { firewallId }),
        size: shape.size,
        architecture: shape.architecture,
        serverHourlyUsdMicros,
        primaryIpv4HourlyUsdMicros,
        runnerVersion: runner.version,
        runnerSha256: runner.sha256,
        placement,
      } satisfies HetznerUiSetup);
      const value = JSON.stringify(next);
      /* Invariant: The settings change before the token does, with placement off, so an interrupted save never leaves a VM that the saved token can't delete. */
      const first =
        changedToken === null
          ? value
          : JSON.stringify({ ...next, placement: false, tokenPending: true });
      const written = await host.replace(SETUP, raw, first, { onlyWithoutVms: moved });
      if (written !== "saved")
        throw new HetznerSetupRefused(written === "open_vm" ? openVm : CHANGED);
      if (changedToken === null) return;
      await deps.saveToken(changedToken);
      if ((await host.replace(SETUP, first, value)) !== "saved")
        throw new HetznerSetupRefused(CHANGED);
    },
  };
}
