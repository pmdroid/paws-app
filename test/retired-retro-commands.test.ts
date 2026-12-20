import { expect, test } from "bun:test";
import { retiredRetroCommands } from "../src/runner-coordinator";

const call = (method: string, path: string) =>
  retiredRetroCommands(new Request(`https://runner.test${path}`, { method }));

test("an older runner that polls for retros gets none and can end one it still holds", async () => {
  expect(await call("GET", "/v1/retro-commands")!.json()).toEqual({ commands: [] });
  expect(await call("POST", "/v1/retro-commands/c1/released")!.json()).toEqual({ ok: true });
  for (const action of ["ack", "input", "result"]) {
    const refused = call("POST", `/v1/retro-commands/c1/${action}`)!;
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "fenced" });
  }
  expect(call("GET", "/v1/commands")).toBeNull();
  expect(call("GET", "/v1/retro-commands/c1/ack")).toBeNull();
});
