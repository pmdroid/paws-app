import type { VerifyReceipt, VerifyStages } from "../src/closeout-spec";

export function memoryReceipts(): VerifyStages["receipts"] {
  const kept = new Map<string, VerifyReceipt>();
  return {
    read: async (binding) => kept.get(binding) ?? null,
    async keep(binding, receipt) {
      kept.set(binding, receipt);
    },
  };
}
