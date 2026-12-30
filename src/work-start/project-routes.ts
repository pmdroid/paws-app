import { z } from "zod";
import { isLocalRepository } from "../core";
import {
  auditWorkspaceAccessSteps,
  connectedRepositorySteps,
  issueSourceInstallSteps,
  memberRepositoriesSteps,
  listWorkspaceRepositoriesSteps,
  readSettingSteps,
  storedWorkspaceModeSteps,
  updateSettingSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type IssueSourceInstallRecord,
  type Q,
  type Steps,
} from "../db";
import { ContractResponseError, readBody, send } from "../http-contract";
import { journalCaught } from "../journal";
import type { WorkRequestOptions } from "./http";
import { workContracts as routes } from "./http-contracts";

export type ProjectDiscovery = (
  workspaceId: string,
  source: string | null,
  cursor: string | null,
  signal: AbortSignal,
) => Promise<{
  source: string;
  label: string;
  installId: string;
  connectedAt: number;
  accountId: string;
  items: { id: string; name: string }[];
  next: string | null;
} | null>;

type Actor = { workspaceId: string; userId: string };
type Page = NonNullable<Awaited<ReturnType<ProjectDiscovery>>>;
const bindings = z.object({
  revision: z.number().int().nonnegative(),
  rows: z.array(z.object({ projectId: z.string(), repository: z.string() })),
});
type Bindings = z.infer<typeof bindings>;
const key = (install: IssueSourceInstallRecord) =>
  "project-routes.v1:" +
  JSON.stringify([
    install.workspaceId,
    install.source,
    install.id,
    install.connectedAt,
    install.account?.id,
  ]);

function* bindingsSteps(q: Q, install: IssueSourceInstallRecord): Steps<Bindings> {
  const stored = yield* readSettingSteps(q, key(install));
  return stored === null ? { revision: 0, rows: [] } : bindings.parse(JSON.parse(stored));
}

function* authorizedSteps(q: Q, actor: Actor, repository: string): Steps<boolean> {
  const { workspaceId, userId } = actor;
  if (!(yield* connectedRepositorySteps(q, workspaceId, repository))) return false;
  if (isLocalRepository(repository)) {
    const member = yield* workspaceMemberSteps(q, workspaceId, userId);
    return (
      workspaceMemberUsable(member) &&
      member.role === "admin" &&
      (yield* storedWorkspaceModeSteps(q)) === "local"
    );
  }
  return (yield* memberRepositoriesSteps(q, workspaceId, userId)).includes(repository);
}

// The tracker identifies a project. Only the active workspace member can authorize its code target.
export function* projectTargetSteps(
  q: Q,
  actor: Actor,
  install: IssueSourceInstallRecord,
  projectId: string,
  teamId?: string,
): Steps<{ repository?: string; problem?: string }> {
  const { rows } = yield* bindingsSteps(q, install);
  const matches = rows.filter((row) => row.projectId === projectId);
  if (!matches.length) return {};
  if (matches.length !== 1)
    return { problem: "Choose a single code target for this project in Projects." };
  const { repository } = matches[0]!;
  if (!(yield* authorizedSteps(q, actor, repository)))
    return {
      problem:
        "The route's code target is unavailable to this member. Ask an admin to review Projects.",
    };
  if (teamId) {
    const restricted = (yield* listWorkspaceRepositoriesSteps(q, actor.workspaceId)).filter(
      (entry) => entry.teamId === teamId,
    );
    if (
      restricted.length &&
      !restricted.some((entry) => entry.repository.toLowerCase() === repository.toLowerCase())
    )
      return { problem: "This project’s target is outside the issue team’s repository access." };
  }
  return { repository };
}

type Edit = z.infer<typeof routes.bindProject.request>;
const changed = "The tracker or project routing changed. Refresh and try again.";

function* applySteps(
  q: Q,
  actor: Actor,
  page: Page,
  edit: Edit | null,
  now: number,
): Steps<{ error: string; status: 403 | 409 } | { body: unknown }> {
  const { workspaceId, userId } = actor;
  // Serialize writes per installation, including the first write before a settings row exists.
  const install = yield* issueSourceInstallSteps(q, workspaceId, page.source, !!edit);
  if (
    !install ||
    install.state !== "connected" ||
    install.revokedAt !== null ||
    install.id !== page.installId ||
    install.account?.id !== page.accountId ||
    install.connectedAt !== page.connectedAt
  )
    return { status: 409, error: changed };
  const member = yield* workspaceMemberSteps(q, workspaceId, userId);
  if (!workspaceMemberUsable(member) || member.role !== "admin")
    return { status: 403, error: "Workspace admin required." };
  const { revision, rows } = yield* bindingsSteps(q, install);
  if (!edit) {
    const { source, label, installId, connectedAt, next } = page;
    return {
      body: {
        source,
        label,
        installId,
        connectedAt,
        next,
        revision,
        projects: page.items.map(({ id, name }) => ({
          id,
          name,
          repository: rows.find((row) => row.projectId === id)?.repository ?? null,
        })),
      },
    };
  }
  const { projectId, repository } = edit;
  if (
    revision !== edit.expectedRevision ||
    edit.source !== page.source ||
    edit.installId !== install.id ||
    edit.connectedAt !== install.connectedAt ||
    !page.items.some(({ id }) => id === projectId)
  )
    return { status: 409, error: changed };
  if (!(yield* authorizedSteps(q, actor, repository)))
    return { status: 403, error: "Choose an authorized code target." };
  const previous = rows.find((row) => row.projectId === projectId);
  if (!edit.enabled && previous?.repository !== repository) return { status: 409, error: changed };
  const remaining = rows.filter((row) => row.projectId !== projectId);
  if (edit.enabled) remaining.push({ projectId, repository });
  yield* updateSettingSteps(
    q,
    key(install),
    () => JSON.stringify({ revision: revision + 1, rows: remaining }),
    now,
  );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId,
    now,
    action: edit.enabled ? "project.route_set" : "project.route_removed",
    subject: JSON.stringify({
      installId: install.id,
      projectId,
      repository,
      previous: previous?.repository ?? null,
    }),
  });
  return { body: { revision: revision + 1 } };
}

export async function projectRoutesRequest(
  request: Request,
  options: WorkRequestOptions,
  csrf: boolean,
): Promise<Response> {
  const { principal, store, discoverProjects } = options;
  const write = request.method === "PUT";
  const contract = write ? routes.bindProject : routes.projects;
  if (!principal) return send(contract, 401, { error: "Sign in to Paws." });
  if (principal.role !== "admin" || (write && !csrf))
    return send(contract, 403, { error: "Workspace admin and valid CSRF token required." });
  if (!write && request.method !== "GET")
    return new Response(null, { status: 405, headers: { allow: "GET, PUT" } });
  const edit = write ? await readBody(routes.bindProject, request, 8192).catch(() => null) : null;
  if (write && !edit) return send(contract, 400, { error: "Choose a project and code target." });
  const query = new URL(request.url).searchParams;
  const source = edit ? edit.source : query.get("source");
  const cursor = edit ? edit.cursor : query.get("cursor");
  if ((cursor?.length ?? 0) > 2048 || (source?.length ?? 0) > 128)
    return send(contract, 400, { error: "Invalid tracker page." });
  try {
    const page = await discoverProjects?.(
      principal.workspaceId,
      source,
      cursor,
      AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    );
    if (!page) return write ? send(contract, 409, { error: changed }) : send(contract, 200, null);
    const result = await store.transaction((q) =>
      applySteps(q, principal, page, edit, options.now?.() ?? Date.now()),
    );
    if ("error" in result) return send(contract, result.status, { error: result.error });
    return send(contract, 200, result.body);
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    journalCaught(error, "projects.routing", null);
    return send(contract, 503, {
      error: "Project routing is unavailable. Check the tracker connection and retry.",
    });
  }
}
