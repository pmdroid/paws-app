import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Db } from "../src/db";
import { createFakeRepositoryConfigReader } from "../src/repository-config";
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
const apiConfig =
  "version: 1\nvm:\n  resources: { cpus: 8, memory_gb: 16 }\n  packages: [libxml2]\n";
const reader = createFakeRepositoryConfigReader({ "acme/web": "version: 2\n" });

beforeEach(async () => {
  reader.files.set("acme/api", apiConfig);
  ({ db, close } = await tempStore());
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 1 }),
  );
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceRepository).values([
      { workspaceId: "ws", repository: "acme/api", teamId: "t" },
      { workspaceId: "ws", repository: "acme/web", teamId: "other" },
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
    readVm: async (repository) => {
      const { vm, error } = await reader.read(repository);
      return { ...vm, ...(error === undefined ? {} : { error }) };
    },
    instaBoxSizes: async () => instaBox,
    now: () => 50,
    role,
    teamIds: ["t"],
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
      source: {
        maxCpus: "default",
        maxMemoryGb: "default",
        pinnedCpus: "default",
        pinnedMemoryGb: "default",
      },
      updatedAt: null,
      updatedBy: null,
    },
    expect.objectContaining({
      repository: "acme/web",
      request: { packages: [], error: expect.stringContaining("`.agents/paws.yaml` is invalid") },
    }),
  ]);
});

test("file settings take precedence and PUT refuses file-set fields", async () => {
  expect((await call("PUT", { repository: "acme/api", maxCpus: 8 })).status).toBe(200);
  reader.files.set(
    "acme/api",
    `${apiConfig}  max: { cpus: 2 }\n  pinned: { cpus: 2, memory_gb: 4 }\n`,
  );
  expect(
    (await call("PUT", { repository: "acme/api", maxCpus: null, maxMemoryGb: 16 })).status,
  ).toBe(409);
  expect((await call("PUT", { repository: "acme/api", pinnedMemoryGb: 4 })).status).toBe(409);
  expect(audits).toHaveLength(1);
  expect((await call("PUT", { repository: "acme/api", maxMemoryGb: 16 })).status).toBe(200);
  expect((await api()).repositories[0]).toMatchObject({
    maxCpus: 2,
    maxMemoryGb: 16,
    pinnedCpus: 2,
    pinnedMemoryGb: 4,
    source: {
      maxCpus: "paws.yaml",
      maxMemoryGb: "dashboard",
      pinnedCpus: "paws.yaml",
      pinnedMemoryGb: "paws.yaml",
    },
  });
  reader.files.set("acme/api", apiConfig);
  expect((await api()).repositories[0]).toMatchObject({ maxCpus: 8, pinnedCpus: null });
});

test("an admin sets and clears a cap and a pin", async () => {
  const cap = await call("PUT", { repository: "Acme/API", maxCpus: 8, maxMemoryGb: 16 });
  expect(cap.status).toBe(200);
  const pin = await call("PUT", {
    repository: "acme/api",
    pinnedCpus: 6,
    pinnedMemoryGb: 12,
  });
  expect(pin.status).toBe(200);
  expect((await api()).repositories[0]).toMatchObject({
    maxCpus: 8,
    maxMemoryGb: 16,
    pinnedCpus: 6,
    pinnedMemoryGb: 12,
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
    updatedAt: null,
  });
  expect(audits.map(([action]) => action)).toEqual(Array(4).fill("settings.repository-vm"));
  expect(audits[1]![1]).toBe(
    "Set the VM settings of acme/api: cap 8 vCPU / 16 GB, pin 6 vCPU / 12 GB",
  );
});

test.each(["member", "observer"])(
  "%s can read team repositories and cannot write their VM settings",
  async (role) => {
    await call("PUT", { repository: "acme/api", maxCpus: 8, pinnedCpus: 6, pinnedMemoryGb: 12 });
    audits.length = 0;
    const response = await call("GET", undefined, role);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      repositories: [
        {
          repository: "acme/api",
          maxCpus: 8,
          maxMemoryGb: null,
          pinnedCpus: 6,
          pinnedMemoryGb: 12,
          source: {
            maxCpus: "dashboard",
            maxMemoryGb: "default",
            pinnedCpus: "dashboard",
            pinnedMemoryGb: "dashboard",
          },
          request: { resources: { cpus: 8, memory_gb: 16 }, packages: ["libxml2"] },
        },
      ],
      sizes: [],
    });
    for (const method of ["PUT", "DELETE"])
      expect((await call(method, { repository: "acme/api", maxCpus: 4 }, role)).status).toBe(403);
    for (const method of ["HEAD", "OPTIONS"])
      expect((await call(method, undefined, role)).status).toBe(403);
    expect(audits).toEqual([]);
  },
);

test("an invalid pin or cap is refused", async () => {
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
  expect(await refused({ size: 4 })).toContain("Unknown field size");
  expect((await call("PUT", { repository: "acme/other", maxCpus: 4 })).status).toBe(404);
  expect((await api()).repositories[0]).toMatchObject({ maxCpus: 4, pinnedCpus: null });
});

test("an unchanged pin that is no longer offered still allows other edits", async () => {
  await call("PUT", { repository: "acme/api", pinnedCpus: 6, pinnedMemoryGb: 12 });
  instaBox = null;
  expect((await call("PUT", { repository: "acme/api", maxMemoryGb: 16 })).status).toBe(200);
  expect((await call("PUT", { repository: "acme/api", maxCpus: 4 })).status).toBe(400);
  expect((await api()).repositories[0]).toMatchObject({
    pinnedCpus: 6,
    maxCpus: null,
    maxMemoryGb: 16,
  });
});

test("concurrent partial edits keep each other's fields, and a refused one stores nothing", async () => {
  const puts = await Promise.all([
    call("PUT", { repository: "acme/api", maxCpus: 8 }),
    call("PUT", { repository: "acme/api", maxMemoryGb: 16 }),
    call("PUT", { repository: "acme/web", pinnedCpus: 3, pinnedMemoryGb: 6 }),
  ]);
  expect(puts.map((response) => response.status)).toEqual([200, 200, 400]);
  const [apiRow, web] = (await api()).repositories;
  expect(apiRow).toMatchObject({ maxCpus: 8, maxMemoryGb: 16 });
  expect(web).toMatchObject({ pinnedCpus: null, updatedAt: null });
});
