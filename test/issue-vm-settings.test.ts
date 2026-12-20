import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { loadSettings, useSettingsStore } from "../src/config";
import { savedSettingsText, sectionSettings, seedSettings } from "./saved-settings";
import { handleIssueVmSettingsRequest, type IssueVmSettingsOptions } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const url = "http://127.0.0.1:8787/api/settings/issue-vm";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function instance() {
  const { db, close } = await tempStore();
  const home = tempHome();
  const configPath = home;
  await seedSettings(db, '[vm_sizes.exe-dev]\nimage = "ubuntu:24.04"\n');
  const settings = await useSettingsStore(configPath, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  const audits: string[] = [];
  const options = (role: string): IssueVmSettingsOptions => ({
    home: configPath,
    csrfToken: "csrf",
    role,
    audit: async (action, subject) => {
      audits.push(`${action}: ${subject}`);
    },
  });
  return { db, configPath, options, audits };
}

function put(body: unknown): Request {
  return new Request(url, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
    body: JSON.stringify(body),
  });
}

test("an admin reads the defaults and replaces a legacy retention setting", async () => {
  const { db, configPath, options, audits } = await instance();
  const read = await handleIssueVmSettingsRequest(new Request(url), options("admin"));
  expect(await read!.json()).toEqual({
    perMember: 2,
    workspaceMax: 10,
    deleteAfterHours: 1,
    exeDevImage: false,
    exeDevStandalone: false,
  });

  await seedSettings(
    db,
    '[vm_sizes.exe-dev]\nimage = "ubuntu:24.04"\n[issue_vm]\nper_member = 2\nworkspace_max = 10\ndelete_after_days = 7\n',
  );
  const legacy = await handleIssueVmSettingsRequest(new Request(url), options("admin"));
  expect(legacy!.status).toBe(200);
  expect(await legacy!.json()).toEqual({
    perMember: 2,
    workspaceMax: 10,
    deleteAfterHours: 1,
    exeDevImage: false,
    exeDevStandalone: false,
  });

  const saved = await handleIssueVmSettingsRequest(
    put({ perMember: 0, workspaceMax: 500, deleteAfterHours: 1440 }),
    options("admin"),
  );
  expect(saved!.status).toBe(200);
  expect(await saved!.json()).toEqual({
    perMember: 0,
    workspaceMax: 500,
    deleteAfterHours: 1440,
    exeDevImage: false,
    exeDevStandalone: false,
  });
  const stored = await savedSettingsText(db);
  expect(stored).toContain(
    "[issue_vm]\nper_member = 0\nworkspace_max = 500\ndelete_after_hours = 1440",
  );
  expect(stored).not.toContain("delete_after_days");
  expect(stored).toContain('image = "ubuntu:24.04"');
  expect(loadSettings(configPath).issueVm).toEqual({
    perMember: 0,
    workspaceMax: 500,
    deleteAfterHours: 1440,
  });
  expect(audits).toEqual([
    "settings.issue_vm: Set issue VM limits: 0 per member, 500 in the workspace, deleted after 1440 hours asleep",
  ]);
});

test("a member can neither read nor change the limits", async () => {
  const { db, options } = await instance();
  const read = await handleIssueVmSettingsRequest(new Request(url), options("member"));
  expect(read!.status).toBe(403);
  const saved = await handleIssueVmSettingsRequest(put({ perMember: 9 }), options("member"));
  expect(saved!.status).toBe(403);
  expect(await savedSettingsText(db)).not.toContain("issue_vm");
});

test("values outside the ranges are refused", async () => {
  const { db, options } = await instance();
  for (const [body, message] of [
    [{ perMember: 51 }, "issue_vm.per_member must be a whole number from 0 to 50"],
    [{ workspaceMax: -1 }, "issue_vm.workspace_max must be a whole number from 0 to 500"],
    [{ deleteAfterHours: 0 }, "issue_vm.delete_after_hours must be a whole number from 1 to 1440"],
    [
      { deleteAfterHours: 1441 },
      "issue_vm.delete_after_hours must be a whole number from 1 to 1440",
    ],
    [
      { deleteAfterHours: 1.5 },
      "issue_vm.delete_after_hours must be a whole number from 1 to 1440",
    ],
    [{ perMember: "2" }, "issue_vm.per_member must be a whole number from 0 to 50"],
    [{ ceiling: 3 }, "issue_vm has an unknown field: ceiling"],
  ] as const) {
    const response = await handleIssueVmSettingsRequest(put(body), options("admin"));
    expect(response!.status).toBe(400);
    expect(((await response!.json()) as { error: string }).error).toStartWith(message);
  }
  expect(await savedSettingsText(db)).not.toContain("issue_vm");
});

test("an admin can toggle exe.dev runner images and older clients preserve the choice", async () => {
  const { db, options } = await instance();
  for (const exeDevImage of [true, false]) {
    const saved = await handleIssueVmSettingsRequest(put({ exeDevImage }), options("admin"));
    expect(saved!.status).toBe(200);
    expect(await saved!.json()).toMatchObject({ exeDevImage });
    expect(await savedSettingsText(db)).toContain(`exe_dev_image = ${exeDevImage}`);
    const limits = await handleIssueVmSettingsRequest(put({ perMember: 3 }), options("admin"));
    expect(await limits!.json()).toMatchObject({ perMember: 3, exeDevImage });
  }
  for (const exeDevImage of ["true", 1, null, [], {}]) {
    const refused = await handleIssueVmSettingsRequest(put({ exeDevImage }), options("admin"));
    expect(refused!.status).toBe(400);
    expect(await refused!.json()).toEqual({ error: "issue_vm.exe_dev_image must be a boolean" });
  }
  expect(await savedSettingsText(db)).toContain("exe_dev_image = false");
});

test("an admin can toggle standalone exe.dev issue VMs and other saves preserve the choice", async () => {
  const { db, options } = await instance();
  for (const exeDevStandalone of [true, false]) {
    const saved = await handleIssueVmSettingsRequest(put({ exeDevStandalone }), options("admin"));
    expect(saved!.status).toBe(200);
    expect(await saved!.json()).toMatchObject({ exeDevStandalone });
    const limits = await handleIssueVmSettingsRequest(put({ perMember: 3 }), options("admin"));
    expect(await limits!.json()).toMatchObject({ perMember: 3, exeDevStandalone });
    expect(await savedSettingsText(db)).toContain(`exe_dev_standalone = ${exeDevStandalone}`);
  }
  const denied = await handleIssueVmSettingsRequest(
    put({ exeDevStandalone: true }),
    options("member"),
  );
  expect(denied!.status).toBe(403);
  const refused = await handleIssueVmSettingsRequest(
    put({ exeDevStandalone: null }),
    options("admin"),
  );
  expect(refused!.status).toBe(400);
  expect(await refused!.json()).toEqual({ error: "issue_vm.exe_dev_standalone must be a boolean" });
});

test("plugin PATCH changes only submitted options and cannot erase workspace limits", async () => {
  const { options } = await instance();
  const patch = (body: unknown) =>
    new Request(url, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      body: JSON.stringify(body),
    });
  await handleIssueVmSettingsRequest(put({ perMember: 3, workspaceMax: 17 }), options("admin"));
  await Promise.all([
    handleIssueVmSettingsRequest(patch({ exeDevImage: true }), options("admin")),
    handleIssueVmSettingsRequest(patch({ exeDevStandalone: true }), options("admin")),
  ]);
  expect(
    (
      await handleIssueVmSettingsRequest(
        patch({ workspaceMax: null, exeDevImage: false }),
        options("admin"),
      )
    )?.status,
  ).toBe(400);
  expect(
    (await handleIssueVmSettingsRequest(patch({ exeDevImage: false }), options("member")))?.status,
  ).toBe(403);
  const state = await handleIssueVmSettingsRequest(new Request(url), options("admin"));
  expect(await state?.json()).toMatchObject({
    perMember: 3,
    workspaceMax: 17,
    exeDevImage: true,
    exeDevStandalone: true,
  });
});
