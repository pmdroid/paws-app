import { expect, test } from "bun:test";
import type { z } from "zod";
import { send } from "../src/http-contract";
import { hootContracts as routes } from "../src/server";

type Work = {
  item_id: string;
  key: string;
  status: string;
  reason: string | null;
  step: string | null;
  url: string;
};
type Expected = {
  connection: { ok: true; creates: "paws_work" };
  current: { valid: true };
  revoke: { revoked: true };
  start: Work;
  status: Work;
};
type Matches<T extends Expected> = T;
export type HootResponses = Matches<{
  [K in keyof Expected]: z.infer<(typeof routes)[K]["responses"][200]>;
}>;

test("each Hoot operation preserves its JSON fields and checks failures", async () => {
  const work = {
    item_id: "01JZ0000000000000000000000",
    key: "APP-1",
    status: "open",
    reason: null,
    step: "implement",
    url: "https://paws.test/dashboard/issues/APP-1",
  };
  const replies: Expected = {
    connection: { ok: true, creates: "paws_work" },
    current: { valid: true },
    revoke: { revoked: true },
    start: work,
    status: { ...work, status: "not_started" },
  };
  for (const name of Object.keys(replies) as (keyof Expected)[]) {
    const route = routes[name];
    expect(await send(route, 200, replies[name]).json()).toEqual(replies[name]);
    for (const status of Object.keys(route.responses).map(Number)) {
      if (status === 200) continue;
      const failure = send(route, status, { error: "Refused" });
      expect(failure.status).toBe(status);
      expect(await failure.json()).toEqual({ error: "Refused" });
    }
  }
});

test("Hoot work accepts optional repositories and keeps its text and identifier limits", () => {
  const schema = routes.start.request;
  const body = { request_id: "f".repeat(64), title: " Title ", description: "One\nTwo\r\n\tThree" };
  for (const repository of [null, undefined, "acme/app"]) {
    const input = { ...body, repository };
    expect(schema.parse(input)).toEqual(input);
  }
  for (const invalid of [
    { request_id: "f".repeat(63) },
    { title: " " },
    { title: "a".repeat(201) },
    { title: "Hi\nthere" },
    { description: "a".repeat(20_001) },
    { description: "Hi\u0000there" },
    { description: "\t" },
    { repository: "/app" },
    { owner: "other" },
  ])
    expect(schema.safeParse({ ...body, ...invalid }).success).toBe(false);
});
