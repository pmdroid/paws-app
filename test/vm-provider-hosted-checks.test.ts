import { createBoatVmPlugin } from "../src/plugins";
import { describe, expect, test } from "bun:test";
import { type ExeDevFetch } from "../packages/plugin-exe-dev/src/client";
import { createBoat } from "../src/plugins";
import { bundledKeyCheck } from "../src/vm-provider-checks";

type Sent = { url: string; method: string };

function fakeFetch(respond: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetch: ExeDevFetch = async (url, init) => {
    const entry = { url, method: String(init.method) };
    sent.push(entry);
    return respond(entry);
  };
  return { fetch, sent };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const signal = new AbortController().signal;
function boat(respond: (sent: Sent) => Response | Promise<Response>) {
  const { fetch, sent } = fakeFetch(respond);
  const client = createBoat({
    fetch,
    readToken: () => "boat-key",
    lookup: () => null,
    timeoutMs: { listVms: 20 },
  });
  return { check: bundledKeyCheck(createBoatVmPlugin(client, () => false)), sent };
}

describe("boat key check", () => {
  test("a working sandbox list is working", async () => {
    const { check, sent } = boat(() =>
      json({
        ok: true,
        sandboxes: [
          { id: "bx_1", state: "idle" },
          { id: "bx_2", state: "archived" },
        ],
      }),
    );
    expect(await check(signal)).toEqual({
      state: "working",
      message: "boat accepted the key.",
      facts: [
        { name: "key", text: "boat accepted the key", level: "ok" },
        { name: "vms", text: "2 sandboxes, 1 not running", level: "ok" },
      ],
    });
    expect(sent).toEqual([{ url: "https://boat.dev/api/v1/sandboxes?limit=200", method: "GET" }]);
  });

  test("401 is rejected, a timeout and a 503 are unreachable", async () => {
    expect(await boat(() => json({ code: "unauthorized" }, 401)).check(signal)).toMatchObject({
      state: "rejected",
      message: "boat refused the key (HTTP 401).",
    });
    const hung = boat(() => new Promise<Response>(() => {}));
    expect(await hung.check(signal)).toMatchObject({
      state: "unreachable",
      message: "boat did not answer in time.",
    });
    expect(await boat(() => json({}, 503)).check(signal)).toMatchObject({ state: "unreachable" });
    expect(hung.sent.every((call) => call.method === "GET")).toBe(true);
  });
});
