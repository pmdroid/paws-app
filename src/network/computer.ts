import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { journal, journalCaught } from "../journal";
import type { NetworkComputer, NetworkComputerHost, NetworkPlugin } from "../plugins";

export type NetworkAddressState =
  | Readonly<{ ready: true; url: string; message: null }>
  | Readonly<{ ready: false; url: null; message: string }>;

type Listener = Readonly<{ port: number; stop(): Promise<void> }>;

const COMMAND_TIMEOUT_MS = 10_000;
const COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
const OWN_ADDRESS =
  "PAWS_RUNNER_ENROLLMENT_HOST and PAWS_RUNNER_ENROLLMENT_URL to an address that the VMs reach";

/* Security: A plugin's command gets none of the secrets in Paws' own environment. */
export const runNetworkCommand: NetworkComputerHost["run"] = (binary, args) =>
  new Promise((resolve) => {
    const { PATH, HOME, LANG } = process.env;
    execFile(
      binary,
      [...args],
      {
        timeout: COMMAND_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: COMMAND_OUTPUT_BYTES,
        env: { PATH, HOME, LANG },
      },
      (error, stdout, stderr) =>
        resolve({
          code: error ? exitCode(error) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        }),
    );
  });

function exitCode(error: { code?: unknown; killed?: boolean }): number {
  if (error.code === "ENOENT") return 127;
  if (typeof error.code === "number") return error.code;
  return error.killed ? 124 : 1;
}

/* Invariant: Serves the runners at the address the plugin reports, and nowhere until it reports one. The network may come up after Paws or get another address, so Paws asks again. */
export function createNetworkAddress(options: {
  label: string;
  computer: NonNullable<NetworkPlugin["computer"]>;
  port: number;
  listen(address: { hostname: string; port: number }): Promise<Listener>;
  run?: NetworkComputerHost["run"];
  everyMs?: number;
  onReady?: () => Promise<unknown>;
}) {
  const { label } = options;
  let state: NetworkAddressState = {
    ready: false,
    url: null,
    message: `Paws has not asked ${label} for this computer's address yet.`,
  };
  let open: { hostname: string; listener: Listener } | null = null;
  let running: Promise<NetworkAddressState> | undefined;
  let stopped = false;

  const blocked = (message: string): NetworkAddressState => ({ ready: false, url: null, message });

  async function close() {
    const current = open;
    open = null;
    await current?.listener.stop().catch((error: unknown) => {
      journalCaught(error, "network.computer.close", null);
    });
  }

  async function ask(): Promise<NetworkAddressState> {
    const computer = await options
      .computer(Object.freeze({ run: options.run ?? runNetworkCommand }))
      .catch((error: unknown): NetworkComputer => {
        journalCaught(error, "network.computer.ask", null);
        return { ok: false, message: `${label} could not tell this computer's address.` };
      });
    if (!computer.ok) return blocked(computer.message);
    const { address, name } = computer;
    if (!isBindable(address) || !isHostName(name))
      return blocked(`${label} gave no usable name and address for this computer.`);
    if (stopped) return blocked("Paws is stopping.");
    if (open?.hostname !== address) {
      await close();
      try {
        const listener = await options.listen({ hostname: address, port: options.port });
        open = { hostname: address, listener };
      } catch (error) {
        journalCaught(error, "network.computer.listen", null);
        return blocked(bindProblem(error, label, address, options.port));
      }
      if (stopped) {
        await close();
        return blocked("Paws is stopping.");
      }
    }
    return {
      ready: true,
      url: `http://${name.toLowerCase()}:${open!.listener.port}`,
      message: null,
    };
  }

  function refresh(): Promise<NetworkAddressState> {
    running ??= ask()
      .then(async (next) => {
        const previous = state;
        state = next;
        if (next.ready && previous.url !== next.url) {
          journal(`runners in other networks reach this Paws at ${next.url}`);
          await options.onReady?.().catch((error: unknown) => {
            journalCaught(error, "network.computer.ready", null);
          });
        }
        if (!next.ready && !stopped && previous.message !== next.message)
          journal(`runners in other networks can't reach this Paws: ${next.message}`);
        return next;
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  }

  const timer = setInterval(() => {
    refresh().catch((error: unknown) => {
      journalCaught(error, "network.computer.refresh", null);
    });
  }, options.everyMs ?? 60_000);
  timer.unref();
  return {
    state: () => state,
    refresh,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
      await close();
    },
  };
}

export type NetworkAddress = ReturnType<typeof createNetworkAddress>;

// Security: A wildcard address would serve plain HTTP to every network this computer is on.
function isBindable(address: string): boolean {
  if (!isIP(address)) return false;
  const host = URL.parse(`http://${isIP(address) === 6 ? `[${address}]` : address}`)?.hostname;
  return host !== undefined && !["0.0.0.0", "[::]", "[::ffff:0:0]"].includes(host);
}

function isHostName(name: string): boolean {
  return (
    !isIP(name) &&
    /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
      name,
    )
  );
}

function bindProblem(error: unknown, label: string, address: string, port: number): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (code === "EADDRINUSE")
    return `Port ${port} at this computer's ${label} address is taken. Set PAWS_RUNNER_NETWORK_PORT to a free port, or set ${OWN_ADDRESS}.`;
  return `Paws can't listen on ${address}:${port}, this computer's ${label} address. Set ${OWN_ADDRESS}.`;
}
