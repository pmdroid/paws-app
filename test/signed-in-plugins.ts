import mcpAccess from "../packages/plugin-mcp-access/src";
import { answerRequest } from "../packages/plugin-mcp-access/src/handler";
import type { SignedInRequests } from "../src/extensions";
import type { NotReady, OwnExtensions } from "../src/extensions/own";
import { createSignedInRequests } from "../src/extensions/signed-in";
import { createMember, type MemberOptions, type RuntimeReadScope } from "../src/outside-requests";
import type { Extension } from "../src/plugins";
import { asInstalled } from "./extension-site";

export const MCP_ADDRESS = "/requests/mcp-access";

/* Why: What a connection that may only read is offered. The last three ask the member for one more permission. */
export const READ_TOOLS = [
  "list_work",
  "get_work",
  "get_work_events",
  "get_work_checks",
  "get_capacity",
  "list_attachments",
  "get_attachment",
  "list_questions",
];
export const LISTED_TOOLS = [...READ_TOOLS, "pause_work", "resume_work", "stop_work"].sort();

type Site = Readonly<{
  plugins?: Extension[];
  /* Why: What a workspace did with a plugin, read again at each request. */
  notReady?: (name: string) => NotReady | null;
  secrets?: readonly string[];
}>;

/* Why: The plugins that answer signed-in requests, without a package build or a store. */
export function signedInPlugins({
  plugins = [mcpAccess()],
  notReady = () => null,
  secrets: read = [],
}: Site = {}): SignedInRequests {
  const own: Pick<OwnExtensions, "list" | "ready" | "pawsOf"> = {
    list: () => plugins.map(asInstalled),
    ready: async (_, { extension }) =>
      notReady(extension.definition.name) ?? { values: {}, saved: {}, revision: 0 },
    pawsOf: (_, { values, signal }, secrets) => {
      secrets.push(...read);
      const paws = {
        settings: async () => values,
        now: Date.now,
        signal,
        secret: async () => null,
      };
      return paws as unknown as ReturnType<OwnExtensions["pawsOf"]>;
    },
  };
  return createSignedInRequests(own as OwnExtensions, new AbortController().signal);
}

/* Why: The tools of MCP access for a member that a test already let in. */
export function mcpToolsFor(
  scope: RuntimeReadScope,
  options: Omit<MemberOptions, "takeWrite"> & Partial<Pick<MemberOptions, "takeWrite">>,
) {
  const member = createMember(scope, { takeWrite: () => ({ allowed: true }), ...options });
  return async (request: Request): Promise<Response> => {
    const answer = await answerRequest(member, request);
    return answer instanceof Response ? answer : Response.json(answer, { status: 403 });
  };
}
