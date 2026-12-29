import { statusApi, type Screen } from "./screen";

const path = "/settings/vm-costs";
const ready = "#vm-cost-limit";
const api = (spentUsd: number | null) => ({
  ...statusApi(),
  "/api/settings/issue-vm/own-spend": { month: "2026-12", spentUsd, monthlyLimitUsd: 50 },
});

export default [
  { name: "settings-vm-costs", path, ready, api: api(12.4), widths: [1440, 1024, 390] },
  { name: "settings-vm-costs-reached", path, ready, api: api(50) },
] satisfies Screen[];
