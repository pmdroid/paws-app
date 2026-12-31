import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const GB = 1024 ** 3;
const NOW = Date.parse(SCREEN_NOW);

const filesystems = (home: [number, number], tmp: [number, number]) => ({
  home: { mount: "/", type: "ext4", totalBytes: home[0] * GB, freeBytes: home[1] * GB },
  tmp: {
    mount: "/tmp",
    type: "tmpfs",
    totalBytes: tmp[0] * GB,
    freeBytes: tmp[1] * GB,
    memory: true,
  },
});
const sizes = (entries: Record<string, [gigabytes: number, files: number]>) =>
  Object.fromEntries(
    Object.entries(entries).map(([key, [size, files]]) => [key, { bytes: size * GB, files }]),
  );
const server = {
  machine: "server",
  takenAt: NOW - 120_000,
  partial: false,
  filesystems: filesystems([20, 11.4], [4, 3.1]),
  categories: sizes({
    evidence: [1.9, 412],
    closeout: [1.1, 960],
    transcripts: [0.8, 318],
    run_files: [0.3, 131],
    temporary: [0.1, 11],
  }),
};
const runner = {
  machine: "runner-1",
  takenAt: NOW - 3_600_000,
  partial: false,
  filesystems: filesystems([200, 61], [16, 1.9]),
  categories: sizes({
    repositories: [40, 12_408],
    tool_caches: [22, 8_120],
    executions: [18, 640],
    worker_logs: [3, 96],
  }),
};

const storage = {
  kind: "s3",
  source: "settings",
  bucket: "paws-evidence",
  endpoint: "https://s3.example.com",
  region: "us-east-1",
  accessKeyId: "AKIA-EXAMPLE-ONLY-7Q",
  hasSecretAccessKey: true,
  hasSessionToken: false,
  closeoutLogRetentionDays: 30,
  deleteUploadedEvidence: false,
};

const api = {
  ...statusApi(),
  "/api/settings/storage": storage,
  "/api/settings/storage-usage": {
    scanning: false,
    live: { ...server.filesystems, checkedAt: NOW },
    snapshots: [server, runner],
    runners: [
      {
        machine: "runner-1",
        name: "build-box",
        state: "fresh",
        online: true,
        reporting: false,
        snapshot: runner,
      },
      {
        machine: "runner-2",
        name: "spare-box",
        state: "missing",
        online: true,
        reporting: false,
        snapshot: null,
      },
    ],
  },
};
const path = "/workspace/storage";
const ready = "#storage-kind";

export default [
  { name: "workspace-storage", path, api, ready },
  {
    name: "workspace-storage-credentials",
    path,
    api,
    ready,
    act: async (page) => {
      await page.getByRole("button", { name: "Replace credentials" }).click();
    },
  },
  {
    name: "workspace-storage-more",
    path,
    api,
    ready,
    act: async (page) => {
      await page.getByText("By category", { exact: true }).click();
      await page.getByText("Not scanned yet.").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-storage-local",
    path,
    api: {
      ...api,
      "/api/settings/storage": {
        ...storage,
        kind: "local",
        bucket: null,
        endpoint: null,
        region: null,
        accessKeyId: null,
        hasSecretAccessKey: false,
        closeoutLogRetentionDays: 14,
        deleteUploadedEvidence: true,
      },
    },
    ready,
    widths: [1440],
  },
] satisfies Screen[];
