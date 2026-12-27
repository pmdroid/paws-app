import { EXE_DEV_ENDPOINT } from "../packages/plugin-exe-dev/src/client";

/* Why: Answers exe.dev's commands over its HTTP API, so the bundled copy and a built package can share one set of VMs. */
export function createFakeExeDevApi() {
  const vms = new Map<string, "running" | "paused">();
  const next: Record<string, () => Response> = {};
  const api = {
    vms,
    commands: [] as string[],
    keys: new Set<string>(),
    share: { status: "private" } as Record<string, unknown>,
    /* Why: The answer to the next command that starts with this word. The command isn't carried out. */
    answer(command: string, respond: () => Response) {
      next[command] = respond;
    },
    loseCreateReply: false,
    async fetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
      if (String(url) !== EXE_DEV_ENDPOINT) throw new Error(`Unexpected request to ${String(url)}`);
      const command = String(init?.body);
      api.commands.push(command);
      api.keys.add(new Headers(init?.headers).get("authorization") ?? "");
      const [word = "", ...args] = command.split(" ");
      const scripted = next[word];
      if (scripted) {
        delete next[word];
        return scripted();
      }
      if (word === "new") {
        const name = args[0]!.slice("--name=".length);
        if (vms.has(name)) return refusal(`VM name ${name} is not available`);
        vms.set(name, "running");
        if (api.loseCreateReply) throw new Error("connection reset");
        return Response.json(vm(name));
      }
      if (word === "ls")
        return Response.json({
          vms: [...vms.keys()].filter((name) => !args[0] || name === args[0]).map(vm),
        });
      const name = word === "share" ? args[1]! : args[0]!;
      if (!vms.has(name)) return refusal(`VM ${name} not found`);
      if (word === "ssh") return new Response(`{"stdout":"${btoa("ready")}"}\n{"exit_code":0}\n`);
      if (word === "share") return Response.json({ vm_name: name, links: [], ...api.share });
      if (word === "rm") vms.delete(name);
      else vms.set(name, word === "pause" ? "paused" : "running");
      return Response.json({});
    },
  };
  function vm(name: string) {
    return {
      vm_name: name,
      status: vms.get(name),
      ssh_dest: `${name}.example.test`,
      https_url: `https://${name}.example.test`,
    };
  }
  return api;
}

export const refusal = (error: string, status = 422) => Response.json({ error }, { status });
