import { createFakeGitReader } from "../../src/closeout-spec/policy";
import {
  changeRepositoryVmSettingSteps,
  insertIssueVmGrantSteps,
  listItemHolds,
  type Q,
  listIssueVmOversizeSteps,
  recordRunnerHostStatusSteps,
  saveVmHostSteps,
} from "../../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  issueVmPlacementSteps,
} from "../../src/issue-vm";
import {
  createFakeRepositoryConfigReader,
  createRepositoryVmReader,
  type RepositoryVm,
} from "../../src/repository-config";
import { dispatch } from "../../src/scheduler";
import { handleVmHostRunnerRequest, type VmHostRunnerView } from "../../src/vm-hosts";
import { workspaceAdmission } from "../fake-workspace";
import { NOW, REPOSITORY, workspaceWithRunners } from "../runner-slot-fixture";
import { waitFor } from "../wait-for";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/repository-config/**",
    "src/issue-vm/dispatch.ts",
    "src/issue-vm/resources.ts",
    "src/vm-hosts/slots.ts",
  ],
  summary:
    "Issue VM admission applies the repository request, cap and pin before allocating capacity.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const host = await pair("vm-host", 4, []);
    await db.run((q) =>
      recordRunnerHostStatusSteps(
        q,
        host,
        {
          cpuCount: 20,
          memoryTotalBytes: 64 * 1024 ** 3,
        },
        NOW,
      ),
    );
    await db.run((q) =>
      saveVmHostSteps(q, {
        runnerId: host,
        vmVcpus: 2,
        vmMemoryGb: 4,
        vmDiskGb: 30,
        reserveVcpus: 4,
        reserveMemoryGb: 8,
        slotCap: null,
        updatedAt: NOW,
        updatedBy: userId,
      }),
    );
    await db.run((q) =>
      insertIssueVmGrantSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        grantedBy: userId,
        limit: 4,
        endsAt: NOW + 60_000,
        now: NOW,
      }),
    );
    const repo = createFakeRepositoryConfigReader({ [REPOSITORY]: "version: 2\n" });
    const driver = createFakeIssueVmDriver();
    const pass = async (read?: () => RepositoryVm | undefined, readOnly?: string) => {
      const { vm: file } = await repo.read(REPOSITORY);
      const options = {
        now: NOW,
        admission: workspaceAdmission(db),
        issueVm: (q: Q, itemId: string) =>
          issueVmPlacementSteps(q, {
            workspaceId: workspace.id,
            memberUserId: userId,
            itemId,
            providers: ["host"],
            now: NOW,
            repository: { name: REPOSITORY, read: read ?? (() => file) },
          }),
      };
      return readOnly ? db.run((q) => options.issueVm(q, readOnly)) : dispatch(db, options);
    };
    const spec = async (id: string) =>
      (await db.run((q) => q.all(q.orm.select().from(q.t.issueVm)))).find((vm) => vm.itemId === id)
        ?.spec;
    const configure = (pinnedCpus: number | null, pinnedMemoryGb: number | null, maxCpus = 4) =>
      db.run((q) =>
        changeRepositoryVmSettingSteps(q, {
          workspaceId: workspace.id,
          repository: REPOSITORY,
          now: NOW,
          updatedBy: userId,
          change: () => ({ maxCpus, maxMemoryGb: 8, pinnedCpus, pinnedMemoryGb }),
        }),
      );
    await queue("default");
    repo.files.set(REPOSITORY, "version: 1\nvm:\n  resources: {cpus: 24, memory_gb: 32}\n");
    await pass();
    const [oversize] = await db.run((q) => listIssueVmOversizeSteps(q, workspace.id));
    const hold = (await listItemHolds(db)).find((entry) => entry.itemId === "default");
    proof.expect(
      "an oversized request stays queued and is recorded without allocating a VM",
      (await spec("default")) === undefined &&
        oversize?.vcpus === 24 &&
        hold?.blockers[0]?.includes("larger than any available issue VM") === true,
      { oversize, hold },
    );
    const git = createFakeGitReader();
    const fetch = git.fetchOriginMain;
    const errors: unknown[] = [];
    git.fetchOriginMain = () => new Promise<never>(() => {});
    const reader = createRepositoryVmReader(git, (error) => errors.push(error), 1_000);
    const readDefault = () => reader(REPOSITORY);
    await pass(readDefault, "default");
    await waitFor(readDefault);
    git.fetchOriginMain = () => Promise.reject(new Error("fake git failure"));
    const rejected = await waitFor(() => reader("throwing-mirror"));
    proof.expect("both read failures log once", errors.length === 2, errors.map(String));
    proof.expect("a rejected read supplies defaults", Bun.deepEquals(rejected, { packages: [] }));
    await pass(readDefault);
    const remaining = await db.run((q) => listIssueVmOversizeSteps(q, workspace.id));
    proof.expect("a fitting request clears the record", remaining.length === 0, remaining);
    const defaultSize = await spec("default");
    proof.expect(
      "a timed-out config gives 4 vCPU and 8 GB",
      defaultSize?.vcpus === 4 && defaultSize.memoryGb === 8,
      defaultSize,
    );
    repo.files.set(
      REPOSITORY,
      "version: 1\nvm:\n  resources: {cpus: 3, memory_gb: 14, disk_gb: 45}\n  packages: [binutils]",
    );
    await queue("large");
    git.put(".agents/paws.yaml", repo.files.get(REPOSITORY)!);
    const gate = Promise.withResolvers<void>();
    git.fetchOriginMain = (mirror) => gate.promise.then(() => fetch(mirror));
    const read = () => reader("large-mirror");
    const holds = await Promise.all([pass(read, "large"), pass(read, "large")]);
    setTimeout(() => gate.resolve(), 100);
    await waitFor(read);
    const waiting = { wait: "Reading the repository VM requirements" };
    proof.expect(
      "read-only placements wait for one git read",
      holds.every((result) => Bun.deepEquals(result, waiting)) &&
        git.calls.lastIndexOf("fetch large-mirror") === 0,
    );
    await pass(read);
    const large = await spec("large");
    proof.expect(
      "the request keeps all its resources and packages",
      large?.vcpus === 3 &&
        large.memoryGb === 14 &&
        large.diskGb === 45 &&
        large.packages[0] === "binutils",
      large,
    );
    const response = await handleVmHostRunnerRequest(
      new Request("https://runner.paws.test/v1/issue-vms?disks=1&resources=1", {
        method: "POST",
        body: JSON.stringify({ running: [] }),
      }),
      host,
      db,
      () => NOW,
    );
    const view = (await response?.json()) as VmHostRunnerView;
    const size = view.vmHost && view.vms.find((vm) => vm.packages?.includes("binutils"))?.size;
    proof.expect(
      "the VM host receives 4 vCPU and 16 GB for a 3 vCPU and 14 GB request",
      !!size && size.vcpus === 4 && size.memoryGb === 16 && size.diskGb === 45,
      size,
    );
    await configure(null, null);
    await queue("held");
    await pass();
    const reason = (await listItemHolds(db)).find((entry) => entry.itemId === "held")?.blockers[0];
    proof.expect(
      "an over-cap request is held without allocating a VM",
      (await spec("held")) === undefined &&
        reason ===
          "VM request 3/14 exceeds this repository's cap 4/8; raise the cap in Settings › Repositories",
      reason,
    );
    await configure(2, 4);
    await pass();
    const pinned = await spec("held");
    proof.expect(
      "the 2/4 pin releases the hold and sets the size",
      pinned?.vcpus === 2 && pinned.memoryGb === 4,
      pinned,
    );
    await configure(null, null, 8);
    repo.files.set(
      REPOSITORY,
      "version: 1\nvm:\n  resources: {cpus: 4, memory_gb: 8}\n  max: {cpus: 2}\n  pinned: {memory_gb: 4}\n",
    );
    await queue("file-settings");
    await pass();
    const capped = await spec("file-settings");
    proof.expect(
      "the file caps a 4 vCPU request at 2 despite the saved cap of 8, and pins memory to 4 GB",
      capped?.vcpus === 2 && capped.memoryGb === 4,
      capped,
    );
    await createIssueVmSweep(db, { drivers: { host: driver }, now: () => NOW })();
    proof.expect(
      "the driver starts exactly the four admitted VMs",
      driver.calls.filter((call) => call.op === "create").length === 4,
    );
  },
} satisfies Proof;
