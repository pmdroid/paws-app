import { expect, test } from "bun:test";
import type { z } from "zod";
import {
  executionContracts as contracts,
  type ControlTarget,
  type ControlRequest,
} from "../src/execution-controls";
import { send } from "../src/http-contract";

type Matches<Expected, Actual extends Expected> = Actual;
type ActionResult = Pick<ControlRequest, "action"> & { itemId: string };
export type ExecutionResponses = [
  Matches<
    Pick<ControlTarget, "actions"> & {
      available: boolean;
      itemId: string | null;
      notice?: string | undefined;
    },
    z.infer<(typeof contracts.read.responses)[200]>
  >,
  Matches<ActionResult & { applied: true }, z.infer<(typeof contracts.apply.responses)[200]>>,
  Matches<
    ActionResult & { applied: false; queued: true },
    z.infer<(typeof contracts.apply.responses)[202]>
  >,
];

test("execution controls keep the cleanup notice and missing item selection", async () => {
  const controls = {
    available: true,
    itemId: "PAS-42",
    actions: ["stop", "clear_stuck_agent"],
    notice: "Cleanup is blocked.",
  };
  expect(await send(contracts.read, 200, controls).json()).toEqual(controls);
  const none = { available: true, itemId: null, actions: [] };
  expect(await send(contracts.read, 200, none).json()).toEqual(none);
});

test("execution results distinguish queued controls and applied retries", async () => {
  const queued = { applied: false, queued: true, itemId: "item", action: "pause" };
  const retried = { applied: true, itemId: "item", action: "retry" };
  expect(await send(contracts.apply, 202, queued).json()).toEqual(queued);
  expect(await send(contracts.apply, 200, retried).json()).toEqual(retried);
});
