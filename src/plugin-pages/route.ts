import { PLUGIN_PAGES_PATH, type PluginPageProblem } from "../dashboard";
import { pluginPageRowSteps } from "../db";
import { send, type RouteContract } from "../http-contract";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { pageContracts as routes } from "./http-contracts";
import {
  listPages,
  openPage,
  PageProblem,
  readRows,
  rowViewsSteps,
  type OpenPage,
  type PageOptions,
  type Reader,
} from "./read";

export type PageAccess = Readonly<{
  principal: Pick<WorkspacePrincipal, "workspaceId" | "userId" | "role">;
  sessionIds: readonly string[];
}>;

const STATUS: Readonly<Record<PluginPageProblem, number>> = {
  ...{ invalid: 400, no_access: 403, removed: 404, no_row: 404, off: 409, failed: 409 },
};
/* Security: The same words for a row that is gone and for one that this person may not see. */
const NO_ROW = "This row doesn't exist, or you don't have access to it.";

async function readRow(options: PageOptions, open: OpenPage, reader: Reader, id: number) {
  const row = await options.store.run(function* (q) {
    const found = yield* pluginPageRowSteps(q, open.of, reader, id);
    return found && (yield* rowViewsSteps(q, open, reader, [found], null))[0]!;
  });
  if (!row) throw new PageProblem("no_row", NO_ROW);
  return { page: open.view, row };
}

export function createPluginPageRoute(options: PageOptions) {
  return async (request: Request, access: PageAccess): Promise<Response | null> => {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname !== PLUGIN_PAGES_PATH && !pathname.startsWith(`${PLUGIN_PAGES_PATH}/`))
      return null;
    const { workspaceId, role } = access.principal;
    const reader = { workspaceId, admin: isWorkspaceAdmin(role), keys: access.sessionIds };
    const parts = pathname.slice(PLUGIN_PAGES_PATH.length).split("/").slice(1);
    const [plugin, rows, row] = parts;
    const answer = async (contract: RouteContract, method: string, body: () => Promise<object>) => {
      if (request.method !== method)
        return new Response(null, { status: 405, headers: { allow: method } });
      try {
        return send(contract, 200, await body());
      } catch (error) {
        if (!(error instanceof PageProblem)) throw error;
        const { problem, message } = error;
        return send(contract, STATUS[problem], { error: message, problem });
      }
    };
    if (!plugin)
      return answer(routes.list, "GET", async () => ({ pages: await listPages(options, reader) }));
    if (parts.length === 1)
      return answer(routes.page, "GET", async () =>
        readRows(options, await openPage(options, reader, plugin), reader, url.searchParams),
      );
    if (parts.length === 3 && rows === "rows" && /^\d{1,15}$/.test(row!))
      return answer(routes.row, "GET", async () =>
        readRow(options, await openPage(options, reader, plugin), reader, Number(row)),
      );
    return Response.json({ error: "Not found." }, { status: 404 });
  };
}
