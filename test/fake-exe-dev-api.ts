import { EXE_DEV_ENDPOINT } from "../packages/plugin-exe-dev/src/client";

/* Why: Answers exe.dev's commands over its HTTP API, so the bundled copy and a built package can share one set of VMs. */
export function createFakeExeDevApi() {
  const vms = new Map<string, "running" | "paused">();
  const next: Record<string, () => Response> = {};
  const created = new Map<string, string>();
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
    account: "paws@example.test",
    /* Why: What the list adds to a VM, such as the tags of the key that made it. */
    listed: new Map<string, Record<string, unknown>>(),
    tags: [] as string[],
    disk: new Map<string, string>(),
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
      if (word === "whoami") return Response.json({ email: api.account, ssh_keys: [] });
      if (word === "new") {
        const name = args[0]!.slice("--name=".length);
        if (vms.has(name)) return refusal(`VM name ${name} is not available`);
        vms.set(name, "running");
        created.set(name, new Date().toISOString());
        api.listed.set(name, { tags: api.tags });
        if (api.loseCreateReply) throw new Error("connection reset");
        return Response.json(vm(name));
      }
      if (word === "ls")
        return Response.json({
          vms: [...vms.keys()]
            .filter((name) => !args[0] || name === args[0])
            .map((name) => ({
              ...vm(name),
              created_at: created.get(name),
              ...api.listed.get(name),
            })),
        });
      const name = word === "share" ? args[1]! : args[0]!;
      if (!vms.has(name)) return refusal(`VM ${name} not found`);
      if (word === "ssh") {
        const written = /echo ([\w-]+) > ([\w/-]+)/.exec(command);
        if (written) api.disk.set(`${name}:${written[2]}`, written[1]!);
        const read = /cat (\/var\/tmp\/[\w/-]+)/.exec(command)?.[1];
        const said = read ? (api.disk.get(`${name}:${read}`) ?? "") : "ready";
        return new Response(`{"stdout":"${btoa(said)}"}\n{"exit_code":0}\n`);
      }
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
