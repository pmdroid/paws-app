import { WORKFLOW_RUN_SHOWN_STATES } from "../core";
import { WORKFLOWS_API_PATH } from "../dashboard";
import { ContractBodyError, errorBody, readBody, send, type RouteContract } from "../http-contract";
import { JsonBodyError } from "../webhook-body";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { workflowContracts as routes } from "./http-contracts";
import { createPeople, type RunsAsked } from "./people";
import type { PeopleOptions } from "./run-page";
import { createSetup, type Saved, type SetupOptions } from "./setup";

const PRESS_BYTES = 128 * 1024;
const TEAM = /^[a-z0-9][a-z0-9-]{0,29}$/;
const NO_RUN = "This run doesn't exist, or you don't have access to it.";

type Access = Readonly<{
  principal: Pick<WorkspacePrincipal, "workspaceId" | "userId" | "role">;
  sessionIds: readonly string[];
}>;

function askedIn(search: URLSearchParams): RunsAsked | null {
  const wanted = search.get("state");
  const state = WORKFLOW_RUN_SHOWN_STATES.find((one) => one === wanted);
  const after = search.get("after");
  const [, waits, id] = /^([01])\.([0-9A-Z]{26})$/.exec(after ?? "") ?? [];
  if ((wanted && !state) || (after && !id)) return null;
  return {
    team: search.get("team") ?? undefined,
    workflow: search.get("workflow") ?? undefined,
    state,
    after: id ? { id, waits: waits === "1" } : undefined,
  };
}

export function createWorkflowsRoute(options: PeopleOptions & SetupOptions) {
  const people = createPeople(options);
  const setup = createSetup(options);

  return async (request: Request, access: Access): Promise<Response | null> => {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname !== WORKFLOWS_API_PATH && !pathname.startsWith(`${WORKFLOWS_API_PATH}/`))
      return null;
    const { workspaceId, userId, role } = access.principal;
    const admin = isWorkspaceAdmin(role);
    const viewer = { workspaceId, userId, keys: access.sessionIds, admin };
    const [head = "", id, ...rest] = pathname.slice(WORKFLOWS_API_PATH.length + 1).split("/");
    const { method } = request;
    const at = (contract: RouteContract, path = id === undefined) =>
      path && rest.length === 0 && contract.method === method;
    const missing = () => Response.json(errorBody.parse({ error: "Not found." }), { status: 404 });

    if (head === "" && at(routes.overview))
      return send(routes.overview, 200, await setup.overview(viewer));
    if (head === "waiting" && at(routes.waiting))
      return send(routes.waiting, 200, { count: await people.waiting(viewer) });
    if (head === "read" && at(routes.read)) {
      const did = await setup.readAgain(viewer);
      return did.ok ? send(routes.read, 200, did) : send(routes.read, 403, { error: did.reason });
    }
    if (head === "runs" && at(routes.runs)) {
      const asked = askedIn(searchParams);
      return asked
        ? send(routes.runs, 200, await people.list(viewer, asked))
        : send(routes.runs, 400, { error: "Paws can't go on from here. Open the page again." });
    }
    if (head === "runs" && id && at(routes.run, true)) {
      const page = await people.read(viewer, id);
      return page ? send(routes.run, 200, page) : send(routes.run, 404, { error: NO_RUN });
    }
    if (head === "runs" && id && at(routes.press, true))
      return reading(routes.press, async () => {
        const did = await people.press(
          viewer,
          id,
          await readBody(routes.press, request, PRESS_BYTES),
        );
        return did ? send(routes.press, 200, did) : send(routes.press, 404, { error: NO_RUN });
      });

    /* Security: Everything from here on says who may use which repository and spend money on machines. */
    const forAdmins = async (contract: RouteContract, save?: () => Promise<Saved>) => {
      if (!admin) return send(contract, 403, { error: "Workspace settings are for admins only." });
      return reading(contract, async () => {
        const saved = await save?.();
        return saved && !saved.ok
          ? send(contract, 409, { error: saved.reason })
          : send(contract, 200, await setup.settings(workspaceId));
      });
    };
    if (head === "settings" && at(routes.settings)) return forAdmins(routes.settings);
    if (head === "source" && at(routes.source))
      return forAdmins(routes.source, async () =>
        setup.saveSource(viewer, (await readBody(routes.source, request, PRESS_BYTES)).repository),
      );
    if (head !== "teams" || !id) return missing();
    if (at(routes.removeTeam, true))
      return forAdmins(routes.removeTeam, () => setup.removeTeam(viewer, id));
    if (at(routes.saveTeam, true))
      return forAdmins(routes.saveTeam, async () =>
        TEAM.test(id)
          ? setup.saveTeam(viewer, id, await readBody(routes.saveTeam, request, PRESS_BYTES))
          : {
              ok: false,
              reason:
                "A team's name is also its folder. Use up to 30 small letters, numbers and hyphens.",
            },
      );
    return missing();
  };
}

async function reading(contract: RouteContract, work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ContractBodyError || error instanceof JsonBodyError)
      return send(contract, 400, { error: "Paws can't read this request." });
    throw error;
  }
}
