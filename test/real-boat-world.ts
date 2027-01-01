import { boatAccount, type BoatVm } from "./real/boat";

export const START = Date.parse("2026-10-01T12:00:00Z");
export const SETTINGS = {
  PAWS_REAL_VM_PROVIDER: "boat" as const,
  PAWS_REAL_BOAT_KEY: "boat-test-key",
  PAWS_REAL_BOAT_ACCOUNT: "user_test",
};

export function boatVm(id: string, hours: number, change: Partial<BoatVm> = {}): BoatVm {
  return {
    id: `bx_${id}`,
    name: `paws-${id}`,
    state: "ready",
    labels: { paws: "runner" },
    createdAt: new Date(START - hours * 60 * 60_000).toISOString(),
    createdById: SETTINGS.PAWS_REAL_BOAT_ACCOUNT,
    ...change,
  };
}

/* Why: Boat's own answers, in the shape of its API reference, so paging, a 404 after the delete and
 * a key of another account are real answers to the code under test.
 */
export function fakeBoatAccount(
  vms: BoatVm[],
  options: { account?: string; pageSize?: number; pageInfo?: object; canStart?: boolean } = {},
) {
  const requests: { method: string; path: string; body: string }[] = [];
  const held = new Map(vms.map((vm) => [vm.id, vm]));
  const disk = new Map<string, string>();
  const open = new Set<string>();
  const pageSize = options.pageSize ?? 200;
  const json = (body: unknown, status = 200) => Response.json(body, { status });

  // Why: The one file a VM run writes and reads back. Any other command just succeeds.
  function command(id: string, body: string): Response {
    const text = (JSON.parse(body) as { command: string }).command;
    const written = /echo (\w+) > (\S+)/.exec(text);
    if (written) disk.set(`${id}:${written[2]}`, written[1]!);
    const read = /cat (\S+)/.exec(text)?.[1]?.replace(/['"\\]+$/, "");
    const stdout = read === undefined ? "" : (disk.get(`${id}:${read}`) ?? "");
    return json({ exitCode: 0, stdout, stderr: "" });
  }

  function answer(method: string, url: URL, body: string): Response {
    const path = url.pathname.replace("/api/v1", "");
    if (path === "/me") return json({ ok: true, user: { id: options.account ?? "user_test" } });
    if (path === "/limits")
      return json({
        canStart: options.canStart ?? true,
        starts: {
          minute: { remaining: 9 },
          hour: { remaining: 9 },
          day: { remaining: 9 },
          unlimited: false,
        },
      });
    if (path === "/sandboxes") {
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const all = [...vms].filter(({ id }) => held.has(id));
      const next = from + pageSize;
      return json({
        sandboxes: all.slice(from, next),
        pageInfo: options.pageInfo ?? {
          hasMore: next < all.length,
          nextCursor: next < all.length ? String(next) : null,
          limit: pageSize,
        },
      });
    }
    const [, id = "", rest] = /^\/sandboxes\/(\w+)(\/\w+)?$/.exec(path) ?? [];
    const vm = held.get(id);
    if (!vm) return json({ ok: false, code: "not_found" }, 404);
    if (rest === "/network")
      return json({
        network: {
          inbound: "boat-only",
          inboundAllow: open.has(id) ? ["0.0.0.0/0"] : [],
          status: "enforced",
        },
      });
    if (rest === "/commands") return command(id, body);
    if (method === "DELETE") held.delete(id);
    return json({ ok: true, sandbox: vm });
  }

  const http = async (url: string, init: RequestInit) => {
    const at = new URL(url);
    const method = init.method ?? "GET";
    const body = String(init.body ?? "");
    requests.push({ method, path: at.pathname.replace("/api/v1", "") + at.search, body });
    return answer(method, at, body);
  };
  return { account: boatAccount(SETTINGS, http), http, requests, held, disk, open };
}
