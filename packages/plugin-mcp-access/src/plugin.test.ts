import { expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  createMember,
  fakeRuntimeReader,
  repositoryOf,
  type RuntimeReadScope,
} from "../../../src/outside-requests";
import { packagedPlugin } from "../../../test/packaged-plugin";
import { MCP_ADDRESS } from "../../../test/signed-in-plugins";
import type createPlugin from "./index";

/* Why: The tools with their descriptions and schemas are 80 KB of JSON. A client may have saved them, so a change shows here by the tool's name. */
const TOOLS = {
  add_attachment: "70c88c0b10d225d4",
  add_work: "b1840ac63ec815ec",
  delete_attachment: "b9c22bf73a691ea7",
  get_attachment: "e333361e383973f4",
  get_capacity: "cc24269b83988ea5",
  get_work: "d210229aa081bb32",
  get_work_checks: "96e8ee99b0e9c118",
  get_work_events: "c9da7650dade6016",
  list_attachments: "dece7cfc1b8789bd",
  list_questions: "0a36f5b22ae00ba3",
  list_work: "f5a7e19b41e2a87b",
  pause_work: "02f40ce4ffe72189",
  resume_work: "1683dfc10aca14da",
  set_dependencies: "486e4df0e368c099",
  start_work: "3ac2ab5ed5647fe4",
  stop_work: "4c0d8cf8335e3b35",
};

const scope: RuntimeReadScope = {
  workspaceId: "ws-1",
  userId: "user-1",
  grantId: "grant-1",
  clientId: "probe",
  repositories: [],
  sessions: null,
  write: true,
  scopes: ["paws:work:control"],
};
const member = createMember(scope, {
  reader: fakeRuntimeReader({ items: [], now: () => new Date(0), repositoryOf }),
  takeWrite: () => ({ allowed: true }),
});

/* Why: The client talks to the package as an admin installs it, not to its sources. */
async function toolsOfThePackage() {
  const { requests } = ((await packagedPlugin("mcp-access")).default as typeof createPlugin)();
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP_ADDRESS, "http://127.0.0.1"), {
      fetch: async (url, init) => {
        const paws = { member } as Parameters<NonNullable<typeof requests>>[0];
        return (await requests!(paws, new Request(url.toString(), init))) as Response;
      },
    }),
  );
  const { tools } = await client.listTools();
  await client.close();
  return tools;
}

const digest = (value: unknown) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

test("a member who allowed everything gets the 16 tools, with unchanged schemas", async () => {
  const tools = await toolsOfThePackage();
  expect(Object.fromEntries(tools.map((tool) => [tool.name, digest(tool)]).sort())).toEqual(TOOLS);
});

test("no tool approves a start, a merge or a question", async () => {
  for (const name of Object.keys(TOOLS)) expect(name).not.toMatch(/approve|merge|answer|decide/);
});
