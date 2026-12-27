import { expect, test } from "bun:test";
import {
  latestGitHubDeliverySteps,
  pruneGitHubDeliveriesSteps,
  recordGitHubDelivery,
  recordGitHubDeliverySteps,
} from "./index";
import { githubDeliveryRows } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const DAY = 24 * 60 * 60 * 1000;

test("a GitHub delivery keeps its id, event and time, and a repeated id is not recorded again", async () => {
  const { db, close } = await tempStore();
  try {
    expect(await recordGitHubDelivery(db, { deliveryId: "d-1", event: "check_run" }, 1_000)).toBe(
      true,
    );
    expect(await recordGitHubDelivery(db, { deliveryId: "d-1", event: "check_run" }, 2_000)).toBe(
      false,
    );
    expect(await githubDeliveryRows(db)).toEqual([
      {
        deliveryId: "d-1",
        event: "check_run",
        receivedAt: 1_000,
        repository: null,
        pullNumber: null,
      },
    ]);
  } finally {
    await close();
  }
});

test("recording a GitHub delivery leaves expired receipts for the prune job", async () => {
  const { db, close } = await tempStore();
  try {
    const now = 20 * DAY;
    await recordGitHubDelivery(db, { deliveryId: "old", event: "check_run" }, now - 15 * DAY);
    expect(await recordGitHubDelivery(db, { deliveryId: "new", event: "check_run" }, now)).toBe(
      true,
    );
    expect((await githubDeliveryRows(db)).map((row) => row.deliveryId)).toEqual(["old", "new"]);
  } finally {
    await close();
  }
});

test("pruning deletes only expired GitHub deliveries in bounded batches", async () => {
  const { db, close } = await tempStore();
  try {
    const cutoff = 6 * DAY;
    for (const [deliveryId, receivedAt] of [
      ["oldest", cutoff - DAY],
      ["expired", cutoff - 1],
      ["at-cutoff", cutoff],
      ["recent", cutoff + DAY],
    ] as const) {
      await recordGitHubDelivery(db, { deliveryId, event: "check_run" }, receivedAt);
    }
    const prune = () => db.transaction((q) => pruneGitHubDeliveriesSteps(q, cutoff, 1));
    const ids = async () => (await githubDeliveryRows(db)).map((row) => row.deliveryId);
    expect(await prune()).toBe(1);
    expect(await ids()).toEqual(["expired", "at-cutoff", "recent"]);
    expect(await prune()).toBe(1);
    expect(await prune()).toBe(0);
    expect(await ids()).toEqual(["at-cutoff", "recent"]);
    await db.transaction((q) => pruneGitHubDeliveriesSteps(q, cutoff + 100 * DAY, 10));
    expect(await ids()).toEqual(["recent"]);
  } finally {
    await close();
  }
});

test("the latest GitHub delivery is the one received last", async () => {
  const { db, close } = await tempStore();
  try {
    expect(await db.run((q) => latestGitHubDeliverySteps(q))).toBeNull();
    await recordGitHubDelivery(db, { deliveryId: "a", event: "push" }, 1_000);
    await recordGitHubDelivery(db, { deliveryId: "b", event: "check_run" }, 1_005);
    expect(await db.run((q) => latestGitHubDeliverySteps(q))).toEqual({
      event: "check_run",
      receivedAt: 1_005,
    });
  } finally {
    await close();
  }
});

test("receipts keep normalized pull metadata without retaining webhook bodies", async () => {
  const { db, close } = await tempStore();
  try {
    for (const [deliveryId, body, pullNumber] of [
      ["review", { repository: { full_name: "Acme/App" }, pull_request: { number: 7 } }, 7],
      ["comment", { repository: { full_name: "Acme/App" }, issue: { number: 8 } }, 8],
      ["string", { repository: { full_name: "Acme/App" }, issue: { number: "7" } }, null],
    ] as const) {
      await recordGitHubDelivery(
        db,
        { deliveryId, event: "issue_comment", payload: JSON.stringify(body) },
        1000,
      );
      expect((await githubDeliveryRows(db)).find((row) => row.deliveryId === deliveryId)).toEqual({
        deliveryId,
        event: "issue_comment",
        repository: "acme/app",
        pullNumber,
        receivedAt: 1000,
      });
    }
  } finally {
    await close();
  }
});

test("delivery receipts prefer the parsed body and tolerate unreadable payloads", async () => {
  const { db, close } = await tempStore();
  try {
    const body = { repository: { full_name: "Acme/App" }, pull_request: { number: 7 } };
    const event = "pull_request";
    await db.run((q) =>
      recordGitHubDeliverySteps(q, { deliveryId: "parsed", event, body, payload: "invalid" }, 1),
    );
    await recordGitHubDelivery(db, { deliveryId: "raw", event, payload: JSON.stringify(body) }, 2);
    await recordGitHubDelivery(db, { deliveryId: "unreadable", event, payload: "invalid" }, 3);
    expect(await githubDeliveryRows(db)).toMatchObject([
      { deliveryId: "parsed", repository: "acme/app", pullNumber: 7 },
      { deliveryId: "raw", repository: "acme/app", pullNumber: 7 },
      { deliveryId: "unreadable", repository: null, pullNumber: null },
    ]);
  } finally {
    await close();
  }
});
