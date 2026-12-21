import { expect, test } from "bun:test";
import { SETTINGS_CONVERSION } from "../src/config";

const upgrade = SETTINGS_CONVERSION.upgrade;

test("a switch that was on keeps its old default when no value was saved", () => {
  expect(upgrade({ experimental: { agent_turn_limit: true, item_spend_budget: true } })).toEqual({
    item_limits: { turns: 15, spend_usd: 60 },
  });
  expect(upgrade({ experimental: { agent_turn_limit: true, item_spend_budget: false } })).toEqual({
    item_limits: { turns: 15 },
  });
});

test("a saved value stays, whether its switch was on or off", () => {
  const item_limits = { turns: 20, spend_usd: 100 };
  for (const on of [true, false])
    expect(
      upgrade({ experimental: { agent_turn_limit: on, item_spend_budget: on }, item_limits }),
    ).toEqual({ item_limits });
  expect(upgrade({ experimental: { item_spend_budget: true }, item_limits: { turns: 0 } })).toEqual(
    { item_limits: { turns: 0, spend_usd: 60 } },
  );
});

test("switches that were off add no limit, and other experimental keys stay", () => {
  expect(
    upgrade({
      experimental: { agent_turn_limit: false, item_spend_budget: false, pr_label_tool: true },
      merge: { order: "queue" },
    }),
  ).toEqual({ experimental: { pr_label_tool: true }, merge: { order: "queue" } });
  expect(upgrade({ experimental: { agent_turn_limit: "true" } })).toEqual({});
});

test("running the upgrade again changes nothing", () => {
  for (const sections of [
    { experimental: { agent_turn_limit: true, pr_label_tool: false } },
    { experimental: { item_spend_budget: true }, item_limits: { turns: 3 } },
    { experimental: { agent_turn_limit: false } },
    { item_limits: { turns: 5 } },
    {},
  ]) {
    const once = upgrade(sections);
    expect(upgrade(once)).toEqual(once);
  }
  const untouched = { experimental: { pr_label_tool: true } };
  expect(upgrade(untouched)).toBe(untouched);
});
