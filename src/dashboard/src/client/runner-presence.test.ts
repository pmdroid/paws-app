import { expect, test } from "bun:test";
import { createRunnerPresence, type RunnerPresence } from "./runner-presence";

const NOW = 1_000_000_000;
const runner = (status: string, seenAgoMs: number | null) => ({
  status,
  metrics: seenAgoMs === null ? null : { reportedAt: NOW - seenAgoMs },
});

function presence(answer: () => Response | Promise<Response>) {
  const seen: (RunnerPresence | null)[] = [];
  const reader = createRunnerPresence(
    (value) => seen.push(value),
    async () => await answer(),
  );
  return { seen, reader, refresh: () => reader.refresh(() => NOW) };
}

test("counts runners with a recent heartbeat and leaves revoked ones out", async () => {
  const { seen, refresh } = presence(() =>
    Response.json({
      runners: [
        runner("active", 5_000),
        runner("paused", 59_000),
        runner("active", 61_000),
        runner("active", null),
        runner("revoked", 1_000),
      ],
    }),
  );
  await refresh();
  expect(seen[0]).toMatchObject({ online: 2, total: 4 });
  expect(seen[0]?.rows?.map((row) => row.state)).toEqual(["Busy", "Paused", "Offline", "Offline"]);
});

test("is unknown without runners or without access, and keeps the last count when offline", async () => {
  const answers = [
    () => Response.json({ runners: [runner("active", 0)] }),
    () => {
      throw new Error("offline");
    },
    () => Response.json({ runners: [] }),
    () => new Response(null, { status: 403 }),
  ];
  const { seen, refresh } = presence(() => answers.shift()!());
  for (let i = 0; i < 4; i++) await refresh();
  expect(seen).toEqual([expect.objectContaining({ online: 1, total: 1 }), null, null]);
});

test("drops an answer that arrives after a reset", async () => {
  const answer = Promise.withResolvers<Response>();
  const { seen, reader, refresh } = presence(() => answer.promise);
  const reading = refresh();
  reader.reset();
  answer.resolve(Response.json({ runners: [runner("active", 0)] }));
  await reading;
  expect(seen).toEqual([null]);
});
