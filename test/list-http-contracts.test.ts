import { expect, test } from "bun:test";
import type { z } from "zod";
import type { InstalledAgentsResponse } from "../src/dashboard";
import { alertsContract } from "../src/alerts";
import { send } from "../src/http-contract";
import { sourceContracts } from "../src/issue-sources";
import { agentsContract } from "../src/server";

type Matches<T, R extends T> = R;
export type AgentListResponse = Matches<
  InstalledAgentsResponse,
  z.infer<(typeof agentsContract.responses)[200]>
>;

test("installed agents retain models and public sign-in metadata", async () => {
  const signIn = {
    id: "browser",
    provider: "example",
    kind: "browser",
    label: "Sign in",
    description: "Open the sign-in page.",
    link: { label: "Read more", url: "https://example.test/docs" },
    notice: { text: "Requires an account.", url: "https://example.test/help" },
  };
  const agent = {
    id: "sample",
    label: "Sample",
    signIns: [signIn],
    models: [{ id: "small", label: "Small", efforts: ["low", "high"] }],
    supports: { accountRules: false, extraUsage: false, skills: true, hooks: true, review: true },
  };
  const body = { admin: false, agents: [agent] };
  expect(await send(agentsContract, 200, body).json()).toEqual(body);
});

test("alerts retain counts and links to the plugin", async () => {
  const body = [
    {
      id: "overlap",
      severity: "warning",
      title: "Overlap",
      detail: "Waiting for shared files.",
      since: 100,
      count: 2,
      plugin: "agent-provider:sample",
    },
  ];
  expect(await send(alertsContract, 200, body).json()).toEqual(body);
});

test("issue source links report whether the current member has connected", async () => {
  const body = { sources: [{ source: "example", label: "Example", linked: false }] };
  expect(await send(sourceContracts.identities, 200, body).json()).toEqual(body);
});
