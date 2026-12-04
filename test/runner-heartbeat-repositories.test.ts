import { expect, test } from "bun:test";
import { createRunnerWorkHttp, type RunnerWork } from "../src/runner-work";

function heartbeatRequest(body: unknown) {
  return new Request("https://paws.test/v1/heartbeat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("a heartbeat passes the runner's repositories, null for all, to the work store", async () => {
  const seen: unknown[] = [];
  const work = {
    heartbeat: (...args: unknown[]) => {
      seen.push(args[8]);
      return { leases: [], fenced: [] };
    },
  } as unknown as RunnerWork;
  const http = createRunnerWorkHttp(work);
  for (const body of [{ repositories: ["acme/looky"] }, { repositories: null }, {}])
    expect((await http(heartbeatRequest(body), "runner"))?.status).toBe(200);
  expect(seen).toEqual([["acme/looky"], null, undefined]);
  expect(
    (await http(heartbeatRequest({ repositories: ["not a repo"] }), "runner"))?.status,
  ).not.toBe(200);
});

test("rolling upgrades strip unknown heartbeat fields and warn once per runner", async () => {
  const calls: unknown[][] = [];
  const logs: string[] = [];
  const work = {
    heartbeat: (...args: unknown[]) => {
      calls.push(args);
      return { leases: [], fenced: [] };
    },
  } as unknown as RunnerWork;
  const http = createRunnerWorkHttp(work, { log: (line) => logs.push(line) });
  const body = {
    capacity: 2,
    cpuCount: 4,
    future: true,
    live: [{ runId: "run", generation: 1, future: true }],
    accounts: { protocol: 1, bindings: [{ bindingId: "binding", agent: "codex", future: 1 }] },
  };
  for (const runner of ["first", "first", "second"]) {
    expect((await http(heartbeatRequest(body), runner, "worker"))?.status).toBe(200);
  }
  expect(calls[0]?.slice(0, 3)).toEqual(["first", 2, { cpuCount: 4 }]);
  expect(calls[0]?.[7]).toEqual([{ runId: "run", generation: 1 }]);
  expect(calls[0]?.[11]).toEqual({
    protocol: 1,
    bindings: [{ bindingId: "binding", agent: "codex" }],
  });
  const warning =
    "runner worker sent unknown heartbeat fields: future, live.0.future, accounts.bindings.0.future";
  expect(logs).toEqual([warning, warning]);
  const invalid = { ...body, live: [{ ...body.live[0], generation: "1" }] };
  expect((await http(heartbeatRequest(invalid), "first"))?.status).toBe(403);
  expect(calls).toHaveLength(3);
});
