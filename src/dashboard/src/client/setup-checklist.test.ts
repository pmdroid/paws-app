import { expect, test } from "bun:test";
import type { SetupResponse } from "../contract";
import { renderSetupChecklist } from "./setup-checklist";

const setup: SetupResponse = {
  role: "member",
  linear: true,
  workspace: "Acme",
  github: true,
  issueVms: true,
  issueVmAllowance: true,
  agent: false,
  delegated: false,
};

for (const { type, hint, action } of [
  {
    type: "api_key",
    hint: "The provider refused your key. Save a new key under Providers.",
    action: "Save a new key",
  },
  {
    type: "subscription",
    hint: "Your sign-in expired. Sign in with a subscription.",
    action: "Sign in again",
  },
] as const)
  test(`an expired ${type} account asks: ${action}`, () => {
    const html = renderSetupChecklist({
      ...setup,
      accountNeeds: [{ agent: "claude", type, state: "expired" }],
    });
    expect(html).toContain(hint);
    expect(html).toContain(`>${action}</a>`);
  });
