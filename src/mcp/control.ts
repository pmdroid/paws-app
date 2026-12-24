import {
  WORK_CONTROL_EFFECTS,
  type RuntimeReadScope,
  type WorkControl,
  type WorkControlCall,
  type WorkControlReceipt,
} from "./contract";

export interface FakeWorkControl extends WorkControl {
  calls: { scope: RuntimeReadScope; call: WorkControlCall }[];
}

export function fakeWorkControl(
  answer: (call: WorkControlCall) => Partial<WorkControlReceipt> = () => ({}),
): FakeWorkControl {
  const calls: FakeWorkControl["calls"] = [];
  const receipts = new Map<string, WorkControlReceipt>();
  return {
    calls,
    async request(scope, call) {
      calls.push({ scope, call });
      const key = `${scope.grantId}:${call.idempotencyKey}`;
      const known = receipts.get(key);
      if (known) return known;
      const receipt: WorkControlReceipt = {
        receiptId: `receipt-${receipts.size + 1}`,
        status: "requested",
        reason: null,
        action: call.action,
        workId: call.workId,
        target: null,
        effects: [...WORK_CONTROL_EFFECTS[call.action]],
        preApproved: false,
        requestedAt: new Date(0).toISOString(),
        decidedAt: null,
        ...answer(call),
      };
      receipts.set(key, receipt);
      return receipt;
    },
  };
}
