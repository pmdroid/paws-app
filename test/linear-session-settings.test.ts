import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { useSettingsStore } from "../src/config";
import {
  putWorkspaceUserSteps,
  readSettingSectionsSteps,
  syncWorkspaceMemberSteps,
} from "../src/db";
import {
  handleLinearSessionSettingsRequest,
  type LinearSessionSettingsOptions,
} from "../src/settings";
import { sectionSettings } from "./saved-settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const url = "http://127.0.0.1:8787/api/settings/linear-session";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function instance() {
  const { db, close } = await tempStore();
  const home = tempHome();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  await db.transaction(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "W1", linearOrganizationId: "ORG1", name: "acme", createdAt: 0 }),
    );
    for (const [id, role] of [
      ["u1", "member"],
      ["u2", "admin"],
    ] as const) {
      yield* putWorkspaceUserSteps(q, {
        id,
        linearUserId: `lin-${id}`,
        name: id,
        email: `${id}@x`,
      });
      const member = { workspaceId: "W1", userId: id, role, active: true, teamIds: [], now: 1 };
      yield* syncWorkspaceMemberSteps(q, member);
    }
  });
  const audits: string[] = [];
  const options = (userId: string, role: string): LinearSessionSettingsOptions => ({
    home,
    csrfToken: "csrf",
    role,
    store: db,
    workspaceId: "W1",
    userId,
    audit: async (action, subject) => {
      audits.push(`${action}: ${subject}`);
    },
  });
  return { db, options, audits };
}

const put = (body: unknown) =>
  new Request(url, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
    body: JSON.stringify(body),
  });

test("a member sets and clears their own level", async () => {
  const { options } = await instance();
  const member = options("u1", "member");
  const read = await handleLinearSessionSettingsRequest(new Request(url), member);
  expect(await read!.json()).toEqual({
    detail: null,
    workspaceDefault: "standard",
    mirrorQuestions: true,
  });
  const set = await handleLinearSessionSettingsRequest(put({ detail: "quiet" }), member);
  expect(await set!.json()).toEqual({
    detail: "quiet",
    workspaceDefault: "standard",
    mirrorQuestions: true,
  });
  const admin = await handleLinearSessionSettingsRequest(new Request(url), options("u2", "admin"));
  expect(await admin!.json()).toEqual({
    detail: null,
    workspaceDefault: "standard",
    mirrorQuestions: true,
  });
  const cleared = await handleLinearSessionSettingsRequest(put({ detail: null }), member);
  expect(await cleared!.json()).toEqual({
    detail: null,
    workspaceDefault: "standard",
    mirrorQuestions: true,
  });
  const bad = await handleLinearSessionSettingsRequest(put({ detail: "loud" }), member);
  expect(bad!.status).toBe(400);
});

test("only an admin changes the workspace default", async () => {
  const { db, options, audits } = await instance();
  const denied = await handleLinearSessionSettingsRequest(
    put({ workspaceDefault: "quiet" }),
    options("u1", "member"),
  );
  expect(denied!.status).toBe(403);
  const saved = await handleLinearSessionSettingsRequest(
    put({ workspaceDefault: "detailed" }),
    options("u2", "admin"),
  );
  expect(saved!.status).toBe(200);
  expect(await saved!.json()).toEqual({
    detail: null,
    workspaceDefault: "detailed",
    mirrorQuestions: true,
  });
  expect(await db.run((q) => readSettingSectionsSteps(q, ["linear_session"]))).toEqual({
    linear_session: { detail: "detailed" },
  });
  expect(audits).toEqual(["settings.linear_session: Set the Linear session default to detailed"]);
});

test("only an admin turns off mirroring questions to Linear, and the default is kept", async () => {
  const { db, options, audits } = await instance();
  const denied = await handleLinearSessionSettingsRequest(
    put({ mirrorQuestions: false }),
    options("u1", "member"),
  );
  expect(denied!.status).toBe(403);
  await handleLinearSessionSettingsRequest(
    put({ workspaceDefault: "quiet" }),
    options("u2", "admin"),
  );
  const off = await handleLinearSessionSettingsRequest(
    put({ mirrorQuestions: false }),
    options("u2", "admin"),
  );
  expect(await off!.json()).toEqual({
    detail: null,
    workspaceDefault: "quiet",
    mirrorQuestions: false,
  });
  expect(await db.run((q) => readSettingSectionsSteps(q, ["linear_session"]))).toEqual({
    linear_session: { detail: "quiet", mirror_questions: false },
  });
  const bad = await handleLinearSessionSettingsRequest(
    put({ mirrorQuestions: "no" }),
    options("u2", "admin"),
  );
  expect(bad!.status).toBe(400);
  const on = await handleLinearSessionSettingsRequest(
    put({ mirrorQuestions: true }),
    options("u2", "admin"),
  );
  expect(((await on!.json()) as { mirrorQuestions: boolean }).mirrorQuestions).toBe(true);
  expect(audits.slice(1)).toEqual([
    "settings.linear_question_mirror: Turned off mirroring questions to the Linear agent session",
    "settings.linear_question_mirror: Turned on mirroring questions to the Linear agent session",
  ]);
});
