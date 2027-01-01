import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveItemLimits, readSettingSections, useMemorySettings } from "../src/config";
import { handleItemLimitSettingsRequest, type ItemLimitSettingsOptions } from "../src/settings";

let dir: string;
let audits: string[];
let release: () => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paws-item-limits-"));
  release = useMemorySettings(dir, '[merge]\norder = "queue"\n').release;
  audits = [];
});

afterEach(() => {
  release();
  rmSync(dir, { recursive: true, force: true });
});

function options(role?: string): ItemLimitSettingsOptions {
  return {
    home: dir,
    csrfToken: "csrf",
    ...(role ? { role } : {}),
    audit: async (action) => void audits.push(action),
  };
}

const url = "http://127.0.0.1:8787/api/settings/item-limits";
const put = (body: unknown) =>
  new Request(url, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
    body: JSON.stringify(body),
  });

test("a member can't read the workspace's limits", async () => {
  const response = await handleItemLimitSettingsRequest(new Request(url), options("member"));
  expect(response!.status).toBe(403);
  expect(await response!.json()).not.toHaveProperty("effective");
});

test("an unset value is no limit, and a repository's value alone turns nothing on", async () => {
  const response = await handleItemLimitSettingsRequest(new Request(url), options("admin"));
  expect(await response!.json()).toEqual({ saved: {}, effective: { turns: 0, spendUsd: 0 } });
  expect(effectiveItemLimits({}, {})).toEqual({ turns: 0, spendUsd: 0 });
  expect(effectiveItemLimits({}, { item_turns: 3 })).toEqual({ turns: 0, spendUsd: 0 });
  const turnsOnly = { item_limits: { turns: 20 } };
  expect(effectiveItemLimits(turnsOnly, { item_turns: 3, item_spend_usd: 5 })).toEqual({
    turns: 3,
    spendUsd: 0,
  });
});

test("an admin saves the workspace limits and paws.yaml still wins", async () => {
  const response = await handleItemLimitSettingsRequest(
    put({ turns: 20, spendUsd: 100 }),
    options("admin"),
  );
  expect(response!.status).toBe(200);
  expect(await response!.json()).toEqual({
    saved: { turns: 20, spendUsd: 100 },
    effective: { turns: 20, spendUsd: 100 },
  });
  expect(audits).toEqual(["settings.item_limits"]);
  const sections = readSettingSections(dir);
  expect(sections["merge"]).toEqual({ order: "queue" });
  expect(effectiveItemLimits(sections)).toEqual({ turns: 20, spendUsd: 100 });
  expect(effectiveItemLimits(sections, { item_turns: 10 })).toEqual({ turns: 10, spendUsd: 100 });
  expect(effectiveItemLimits(sections, { item_spend_usd: 0 })).toEqual({ turns: 20, spendUsd: 0 });
});

test("a member or an out-of-range value cannot write", async () => {
  const member = await handleItemLimitSettingsRequest(put({ turns: 20 }), options("member"));
  expect(member!.status).toBe(403);
  const turns = await handleItemLimitSettingsRequest(put({ turns: 1001 }), options("admin"));
  expect(turns!.status).toBe(400);
  expect(await turns!.json()).toEqual({ error: "Item limit turns must be at most 1000" });
  const spend = await handleItemLimitSettingsRequest(put({ spendUsd: 2.5 }), options("admin"));
  expect(await spend!.json()).toEqual({ error: "Item limit spendUsd must be a whole number" });
  expect(effectiveItemLimits(readSettingSections(dir))).toEqual({ turns: 0, spendUsd: 0 });
  expect(audits).toEqual([]);
});
