import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { VmPluginSetupHost } from "../../../src/plugins/api";
import type { HetznerFirstBootConfig } from "./first-boot";
import type { HetznerVmConfig } from "./plugin";

const SETUP = "setup";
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
export type HetznerEndpoints = Readonly<{ controlPlaneUrl: string }>;
export type HetznerConfig = Readonly<
  HetznerVmConfig &
    Required<Pick<HetznerVmConfig, "size" | "placement">> &
    Pick<HetznerFirstBootConfig, "runnerVersion" | "runnerSha256" | "controlPlaneUrl">
>;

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

function parseSetup(saved: string): HetznerUiSetup | null {
  try {
    return setupSchema.parse(JSON.parse(saved));
  } catch {
    // Why: Settings saved in the dashboard must never stop Paws from starting. An admin can save them again.
    return null;
  }
}

async function readStoredSetup(host: VmPluginSetupHost) {
  const raw = await host.read(SETUP);
  return { raw, setup: raw === null ? null : parseSetup(raw) };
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

// Why: Cleanup needs no address of Paws; placement stays off without one.
const NO_ADDRESS = "https://paws.invalid";

function runtimeConfig(
  setup: HetznerUiSetup,
  endpoints: HetznerEndpoints | null,
  accepts: (runnerVersion: string) => boolean,
): HetznerConfig {
  const { serverType, location, serverHourlyUsdMicros, primaryIpv4HourlyUsdMicros } = setup;
  return {
    placement:
      setup.placement && !setup.tokenPending && endpoints !== null && accepts(setup.runnerVersion),
    serverType,
    image: IMAGE,
    location,
    ...(setup.firewallId === undefined ? {} : { firewallId: setup.firewallId }),
    installationId: setup.installationId,
    size: setup.size,
    runnerVersion: setup.runnerVersion,
    runnerSha256: { [setup.architecture]: setup.runnerSha256 },
    controlPlaneUrl: endpoints?.controlPlaneUrl ?? NO_ADDRESS,
    quote: {
      location,
      serverType,
      serverHourlyUsdMicros,
      primaryIpv4HourlyUsdMicros,
      hourlyCeilingUsdMicros: serverHourlyUsdMicros + primaryIpv4HourlyUsdMicros,
      // Why: The admin's price holds until they save another one.
      expiresAt: Number.MAX_SAFE_INTEGER,
    },
  };
}

/* Why: Deleting a server takes only the installation ID on its record. Nothing here can start one: placement is off, and no such runner release exists. */
function cleanupConfig({
  installationId,
  serverType,
  location,
}: Awaited<ReturnType<VmPluginSetupHost["openVms"]>>[number]): HetznerConfig {
  return {
    placement: false,
    serverType,
    image: IMAGE,
    location,
    installationId,
    size: { vcpus: 1, memoryGb: 1, diskGb: 1 },
    runnerVersion: "0.0.0",
    runnerSha256: { amd64: "0".repeat(64) },
    controlPlaneUrl: NO_ADDRESS,
  };
}

const EARLIER_VM =
  "A Hetzner VM from earlier settings is still open, so Paws makes no new ones. Once Paws has deleted it, save the settings and restart Paws.";
const OPEN_VM =
  "A Hetzner VM is still open. Wait until Paws has deleted it before changing the token, location, server type or firewall.";
const UNREADABLE = "Paws could not load the saved Hetzner settings.";
const UNREADABLE_OPEN = `${UNREADABLE} A Hetzner VM is still open and costs money. Paws can't delete it or take new settings until it can read the old ones, for example with the plugin version that saved them. You can delete the server in the Hetzner console, but Paws keeps counting its cost.`;

export async function unreadableProblem(host: VmPluginSetupHost) {
  return (await host.openVms()).length > 0 ? UNREADABLE_OPEN : `${UNREADABLE} Save them again.`;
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
 * that has a public HTTPS name. Returns why not, otherwise.
 */
export function hetznerEndpoints(
  publicUrl: string | null,
  privateAddress?: (name: string) => boolean,
): HetznerEndpoints | string {
  const controlPlaneUrl = publicOrigin(publicUrl, privateAddress);
  if (controlPlaneUrl === null)
    return "Hetzner VMs reach Paws over the internet, so Paws needs a public HTTPS address, outside localhost and private networks.";
  return { controlPlaneUrl };
}

export async function openHetznerSetup(
  host: VmPluginSetupHost,
  endpoints: HetznerEndpoints | string,
) {
  const { accepts } = host.runner;
  // Why: Reads the store, so the form shows a save made since startup before the restart.
  const values = async () => formValues((await readStoredSetup(host)).setup);
  async function save(
    input: Readonly<Record<string, string | boolean>>,
    deps: HetznerSetupDeps,
    shown?: Readonly<FormValues>,
  ) {
    const { raw, setup: current } = await readStoredSetup(host);
    if (shown && !isDeepStrictEqual(shown, formValues(current)))
      throw new HetznerSetupRefused(CHANGED);
    const text = (id: string) => (typeof input[id] === "string" ? input[id] : undefined);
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
      typeof input.placement === "boolean" ? input.placement : (current?.placement ?? false);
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
    if (moved && (await host.openVms()).length > 0) throw new HetznerSetupRefused(openVm);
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
  }
  const { raw, setup } = await readStoredSetup(host);
  const reachable = typeof endpoints === "string" ? null : endpoints;
  // Why: A server that other settings made carries their installation ID, which only its record still holds.
  const earlier =
    raw !== null && setup === null
      ? undefined
      : (await host.openVms()).find((vm) => vm.installationId !== setup?.installationId);
  if (earlier)
    return {
      config: cleanupConfig(earlier),
      size: null,
      current: () => false,
      problem: EARLIER_VM,
      values,
      save,
    };
  return {
    config: setup && runtimeConfig(setup, reachable, accepts),
    size: setup && setup.size,
    /* Invariant: A process that started before the last save creates no VM. It shares the setting's lock with save(), so a VM is either open before the token changes or never made. */
    current:
      setup === null
        ? undefined
        : (text: string | null) => {
            const saved = text === null ? null : parseSetup(text);
            return saved !== null && sameTarget(saved, setup);
          },
    problem: !setup?.placement
      ? raw !== null && !setup
        ? await unreadableProblem(host)
        : null
      : typeof endpoints === "string"
        ? endpoints
        : !accepts(setup.runnerVersion)
          ? "The saved runner release is too old. Save the Hetzner settings again to use the current one."
          : null,
    values,
    save,
  };
}
