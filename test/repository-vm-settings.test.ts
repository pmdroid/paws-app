import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Db } from "../src/db";
import { createFakeRepositoryVmReader } from "../src/repository-vm";
import {
  REPOSITORY_VM_SETTINGS_PATH,
  handleRepositoryVmSettingsRequest,
  type RepositoryVmSettingsOptions,
} from "../src/settings";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

let db: Db;
let close: () => Promise<void>;
let audits: [string, string][];
let instaBox: [number, number][] | null;
const reader = createFakeRepositoryVmReader({
  "acme/api": "specVersion: '1'\nresources:\n  cpus: 8\n  memory_gb: 16\npackages: [libxml2]\n",
  "acme/web": "specVersion: 2\n",
});

beforeEach(async () => {
  ({ db, close } = await tempStore());
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
  );
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceRepository).values([
      { workspaceId: "ws", repository: "acme/api", teamId: "t" },
      { workspaceId: "ws", repository: "acme/web", teamId: "t" },
    ]),
  );
  audits = [];
  instaBox = [[6, 12]];
});

afterEach(() => close());

function call(method: string, body?: unknown, role = "admin") {
  const options: RepositoryVmSettingsOptions = {
    store: db,
    csrfToken: "csrf",
    workspaceId: "ws",
    readVm: reader.read,
    instaBoxSizes: async () => instaBox,
    now: () => 50,
    role,
    userId: "u1",
    audit: async (action, subject) => {
      audits.push([action, subject]);
    },
  };
  return handleRepositoryVmSettingsRequest(
    new Request(`http://127.0.0.1${REPOSITORY_VM_SETTINGS_PATH}`, {
      method,
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    options,
  ) as Promise<Response>;
}

async function api() {
  return (await (await call("GET")).json()) as {
    repositories: Record<string, unknown>[];
    sizes: number[][];
  };
}

test("GET shows each repository's file request beside its settings", async () => {
  const listed = await api();
  expect(listed.sizes.map((size) => size.join("/"))).toEqual([
    "2/4",
    "4/8",
    "6/12",
    "8/16",
    "16/32",
  ]);
  expect(listed.repositories).toEqual([
    {
      repository: "acme/api",
      request: { resources: { cpus: 8, memory_gb: 16 }, packages: ["libxml2"] },
      maxCpus: null,
      maxMemoryGb: null,
      pinnedCpus: null,
      pinnedMemoryGb: null,
      approvedPackages: [],
      updatedAt: null,
      updatedBy: null,
    },
    expect.objectContaining({
      repository: "acme/web",
      request: { packages: [], error: expect.stringContaining("`.agents/vm.yaml` is invalid") },
    }),
  ]);
});

test("an admin sets and clears a cap, a pin and approved packages", async () => {
  const cap = await call("PUT", { repository: "Acme/API", maxCpus: 8, maxMemoryGb: 16 });
  expect(cap.status).toBe(200);
  const pin = await call("PUT", {
    repository: "acme/api",
    pinnedCpus: 6,
    pinnedMemoryGb: 12,
    approvedPackages: ["libxml2", "libc6-dev", "libxml2"],
  });
  expect(pin.status).toBe(200);
  expect((await api()).repositories[0]).toMatchObject({
    maxCpus: 8,
    maxMemoryGb: 16,
    pinnedCpus: 6,
    pinnedMemoryGb: 12,
    approvedPackages: ["libxml2", "libc6-dev"],
    updatedAt: 50,
    updatedBy: "u1",
  });
  expect(
    (await call("PUT", { repository: "acme/api", pinnedCpus: null, pinnedMemoryGb: null })).status,
  ).toBe(200);
  expect((await api()).repositories[0]).toMatchObject({ maxCpus: 8, pinnedCpus: null });

  expect((await call("DELETE", { repository: "acme/api" })).status).toBe(200);
  expect((await api()).repositories[0]).toMatchObject({
    maxCpus: null,
    maxMemoryGb: null,
    approvedPackages: [],
    updatedAt: null,
  });
  expect(audits.map(([action]) => action)).toEqual(Array(4).fill("settings.repository-vm"));
  expect(audits[1]![1]).toBe(
    "Set the VM settings of acme/api: cap 8 vCPU / 16 GB, pin 6 vCPU / 12 GB, packages libxml2 libc6-dev",
  );
});

test("a member gets 403 and nothing changes", async () => {
  for (const method of ["GET", "PUT", "DELETE"])
    expect((await call(method, { repository: "acme/api", maxCpus: 4 }, "member")).status).toBe(403);
  expect(audits).toEqual([]);
});

test("an invalid pin, cap or package is refused", async () => {
  await call("PUT", { repository: "acme/api", maxCpus: 4, maxMemoryGb: 8 });
  const refused = async (body: Record<string, unknown>) => {
    const response = await call("PUT", { repository: "acme/api", ...body });
    expect(response.status).toBe(400);
    return ((await response.json()) as { error: string }).error;
  };
  expect(await refused({ pinnedCpus: 3, pinnedMemoryGb: 6 })).toContain(
    "No offered VM size is 3 vCPU / 6 GB",
  );
  expect(await refused({ pinnedCpus: 8, pinnedMemoryGb: 16 })).toBe(
    "The pinned size must not exceed the cap.",
  );
  expect(await refused({ pinnedCpus: 4 })).toBe(
    "Pin both pinnedCpus and pinnedMemoryGb, or neither.",
  );
  expect(await refused({ maxCpus: 65 })).toContain("maxCpus must be a number above 0");
  expect(await refused({ maxMemoryGb: 0 })).toContain("maxMemoryGb must be a number above 0");
  expect(await refused({ approvedPackages: ["libxml2; rm -rf /"] })).toContain("approvedPackages");
  expect(await refused({ approvedPackages: "libxml2" })).toContain("approvedPackages");
  expect(await refused({ size: 4 })).toContain("Unknown field size");
  expect((await call("PUT", { repository: "acme/other", maxCpus: 4 })).status).toBe(404);
  expect((await api()).repositories[0]).toMatchObject({ maxCpus: 4, pinnedCpus: null });
});

test("an unchanged pin that is no longer offered still allows other edits", async () => {
  await call("PUT", { repository: "acme/api", pinnedCpus: 6, pinnedMemoryGb: 12 });
  instaBox = null;
  expect((await call("PUT", { repository: "acme/api", approvedPackages: ["git"] })).status).toBe(
    200,
  );
  expect((await call("PUT", { repository: "acme/api", maxCpus: 4 })).status).toBe(400);
  expect((await api()).repositories[0]).toMatchObject({
    pinnedCpus: 6,
    maxCpus: null,
    approvedPackages: ["git"],
  });
});

test("concurrent partial edits keep each other's fields, and a refused one stores nothing", async () => {
  const puts = await Promise.all([
    call("PUT", { repository: "acme/api", maxCpus: 8 }),
    call("PUT", { repository: "acme/api", approvedPackages: ["git"] }),
    call("PUT", { repository: "acme/web", pinnedCpus: 3, pinnedMemoryGb: 6 }),
  ]);
  expect(puts.map((response) => response.status)).toEqual([200, 200, 400]);
  const [apiRow, web] = (await api()).repositories;
  expect(apiRow).toMatchObject({ maxCpus: 8, approvedPackages: ["git"] });
  expect(web).toMatchObject({ pinnedCpus: null, updatedAt: null });
});
