import { PLUGIN_PAGES_PATH, type PluginPageProblem } from "../dashboard";
import { ContractBodyError, readBody, send, type RouteContract } from "../http-contract";
import { JsonBodyError } from "../webhook-body";
import { isWorkspaceAdmin } from "../workspace";
import { askHelperAgain } from "./helper";
import { pageContracts as routes } from "./http-contracts";
import { pressButton, readRow, type PageAccess } from "./press";
import { listPages, openPage, PageProblem, readRows, type PageOptions } from "./read";

const STATUS: Readonly<Record<PluginPageProblem, number>> = {
  ...{
    invalid: 400,
    no_access: 403,
    removed: 404,
    no_row: 404,
    off: 409,
    failed: 409,
    refused: 409,
  },
};
const PRESS_BYTES = 128 * 1024;

export function createPluginPageRoute(options: PageOptions) {
  return async (request: Request, access: PageAccess): Promise<Response | null> => {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname !== PLUGIN_PAGES_PATH && !pathname.startsWith(`${PLUGIN_PAGES_PATH}/`))
      return null;
    const { workspaceId, userId, role } = access.principal;
    const admin = isWorkspaceAdmin(role);
    const reader = { ...{ workspaceId, userId, admin }, keys: access.sessionIds };
    const parts = pathname.slice(PLUGIN_PAGES_PATH.length).split("/").slice(1);
    const [plugin, rows, row, last] = parts;
    const answer = async (contract: RouteContract, method: string, body: () => Promise<object>) => {
      if (request.method !== method)
        return new Response(null, { status: 405, headers: { allow: method } });
      try {
        return send(contract, 200, await body());
      } catch (error) {
        if (error instanceof ContractBodyError || error instanceof JsonBodyError)
          return send(contract, 400, { error: "Paws can't read this press.", problem: "invalid" });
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
    if (parts.length === 2 && rows === "press")
      return answer(routes.press, "POST", async () =>
        pressButton(options, access, plugin, await readBody(routes.press, request, PRESS_BYTES)),
      );
    if (parts.length === 3 && rows === "rows" && /^\d{1,15}$/.test(row!))
      return answer(routes.row, "GET", async () =>
        readRow(options, await openPage(options, reader, plugin), reader, Number(row)),
      );
    if (parts.length === 4 && last === "helper" && rows === "rows" && /^\d{1,15}$/.test(row!))
      return answer(routes.helper, "POST", async () => {
        const open = await openPage(options, reader, plugin);
        await askHelperAgain(options, open, reader, access, Number(row));
        return readRow(options, open, reader, Number(row));
      });
    return Response.json({ error: "Not found." }, { status: 404 });
  };
}
