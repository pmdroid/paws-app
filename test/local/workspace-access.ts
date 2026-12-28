import { openStoreWithAgents } from "../agent-facts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  changeWorkspaceRevocation,
  changeWorkspaceRole,
  workspaceMember,
  type Db,
} from "../../src/db";
import {
  issueWorkspaceSession,
  requestWorkspaceSession,
  workspaceSessionCookie,
  WORKSPACE_COOKIE,
} from "../../src/workspace";
import { githubSignIn } from "../github-sign-in";
import { copyMigratedPglite } from "../pglite";

const auditCount = async (db: Db) =>
  (await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)))).length;

export async function probeWorkspaceAccess(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true });
  const path = join(root, "pglite");
  await copyMigratedPglite(path);
  const opened = await openStoreWithAgents({ url: null, pgliteDir: path });
  const db = opened.store;
  const { principal: admin, member } = await githubSignIn(db, root);
  const now = Date.now();
  const { workspaceId, userId } = member;
  const change = { workspaceId, userId, actorId: admin.userId };
  observe(
    "the GitHub setup and invitation give the two people their roles",
    admin.role === "admin" && member.role === "member" && admin.workspaceId === workspaceId,
    { first: admin.role, invited: member.role },
  );
  await changeWorkspaceRole(db, { ...change, role: "admin", now });
  const promoted = await workspaceMember(db, workspaceId, userId);
  observe(
    "an admin can grant an invited member a role without a tracker",
    promoted?.role === "admin" && promoted.teamIds.join() === workspaceId,
    promoted,
  );
  const issued = await issueWorkspaceSession(db, {
    userId,
    workspaceId,
    now,
  });
  const cookie = `${WORKSPACE_COOKIE}=${issued.token}`;
  const request = new Request("https://paws.example.invalid/api/issues", { headers: { cookie } });
  const stored = JSON.stringify(
    await db.run((q) => q.all(q.orm.select().from(q.t.workspaceSession))),
  );
  observe(
    "browser session is stored as a hash and uses secure cookie attributes",
    !stored.includes(issued.token) &&
      ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"].every((part) =>
        workspaceSessionCookie(issued.token).includes(part),
      ),
    {
      plaintextTokenStored: stored.includes(issued.token),
      cookieAttributes: workspaceSessionCookie("redacted").split(";").slice(1),
    },
  );
  const fixture = resolve(import.meta.dir, "../fixtures/workspace-session-server.ts");
  await opened.close();
  const responses: unknown[] = [];
  for (let restart = 0; restart < 2; restart++) {
    const child = Bun.spawn([process.execPath, "--no-env-file", fixture, path], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = child.stdout.getReader();
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
    let text = "";
    try {
      while (!text.includes("\n")) {
        const next = await reader.read();
        if (next.done) throw new Error("Workspace fixture stopped before listening.");
        text += new TextDecoder().decode(next.value);
      }
      const { origin } = JSON.parse(text.split("\n")[0]!) as { origin: string };
      const anonymous = await fetch(origin);
      const response = await fetch(origin, { headers: { cookie } });
      const principal = await response.json();
      responses.push({
        pid: child.pid,
        status: response.status,
        anonymous: anonymous.status,
        principal,
      });
    } finally {
      clearTimeout(timeout);
      child.kill("SIGTERM");
      await child.exited;
      reader.releaseLock();
    }
  }
  const expected = JSON.stringify({
    workspaceId,
    userId,
    role: "admin",
    teamIds: [workspaceId],
    authenticatedAt: now,
  });
  observe(
    "owned HTTP subprocess restart preserves session identity and ownership",
    responses.every((raw) => {
      const value = raw as { status: number; anonymous: number; principal: unknown };
      return (
        value.status === 200 &&
        value.anonymous === 401 &&
        JSON.stringify(value.principal) === expected
      );
    }),
    responses,
  );
  const reopened = await openStoreWithAgents({ url: null, pgliteDir: path });
  const restored = reopened.store;
  const idle = await issueWorkspaceSession(restored, {
    userId,
    workspaceId,
    now,
  });
  const idleRequest = new Request(request.url, {
    headers: { cookie: `${WORKSPACE_COOKIE}=${idle.token}` },
  });
  const day = 24 * 60 * 60_000;
  const liveBeforeIdleLimit =
    (await requestWorkspaceSession(restored, idleRequest, now + 30 * day - 1)) !== null;
  const extendedByUse =
    (await requestWorkspaceSession(restored, idleRequest, now + 59 * day)) !== null;
  const idleExpiry =
    (await requestWorkspaceSession(restored, idleRequest, now + 90 * day)) === null;
  observe(
    "browser sessions extend on each use and expire after thirty idle days",
    liveBeforeIdleLimit && extendedByUse && idleExpiry,
    { liveBeforeIdleLimit, extendedByUse, idleExpiry },
  );
  const revoke = () =>
    changeWorkspaceRevocation(restored, { ...change, revoked: true, now: now + 2 });
  await revoke();
  observe(
    "membership removal invalidates an existing browser session",
    (await requestWorkspaceSession(restored, request, now + 2)) === null,
    {
      member: await workspaceMember(restored, workspaceId, userId),
      remainingSessions: (
        await restored.run((q) => q.all(q.orm.select().from(q.t.workspaceSession)))
      ).length,
    },
  );
  const audits = await auditCount(restored);
  await revoke();
  const membership = await workspaceMember(restored, workspaceId, userId);
  observe(
    "the member stays revoked until an admin restores access",
    membership?.revokedAt === now + 2 && membership.revokedBy === admin.userId,
    membership,
  );
  const repeatedAudits = await auditCount(restored);
  observe(
    "repeated membership revocation preserves an idempotent audit",
    audits === repeatedAudits,
    { audits, repeatedAudits },
  );
  await changeWorkspaceRevocation(restored, { ...change, revoked: false, now: now + 4 });
  const returned = await issueWorkspaceSession(restored, {
    userId,
    workspaceId,
    now: now + 4,
  });
  const returnedRequest = new Request(request.url, {
    headers: { cookie: `${WORKSPACE_COOKIE}=${returned.token}` },
  });
  const returnedPrincipal = (await requestWorkspaceSession(restored, returnedRequest, now + 4))
    ?.principal;
  observe(
    "restoring access retains the manually granted admin role",
    returnedPrincipal?.role === "admin" &&
      (await requestWorkspaceSession(restored, request, now + 4)) === null,
    {
      role: returnedPrincipal?.role,
      oldSessionRevoked: (await requestWorkspaceSession(restored, request, now + 4)) === null,
    },
  );
  let liveWhileUsed = true;
  for (let days = 20; days <= 120; days += 20)
    liveWhileUsed &&=
      (await requestWorkspaceSession(restored, returnedRequest, now + 4 + days * day)) !== null;
  observe("regularly used browser sessions stay signed in beyond thirty days", liveWhileUsed, {
    liveWhileUsed,
  });
  writeFileSync(
    join(root, "audit.json"),
    JSON.stringify(
      await restored.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit))),
      null,
      2,
    ),
  );
  await reopened.close();
}
