import { describe, expect, test } from "bun:test";
import { hostPart } from "../src/code-host";
import {
  createPluginRegistry,
  runCodeHostContract,
  type ChangeRef,
  type CodeHostFixture,
  type FakeHostCheck,
  type MergeChangeResult,
  type ReadyToMerge,
} from "../src/plugins";

/* Why: What a host answers. Each host's fixture turns it into that host's own answers. */
export type HostScenario = {
  checks?: readonly FakeHostCheck[];
  required?: readonly string[];
  fault?: "checks" | "page" | "rules" | "merge";
  refuses?: "queue" | "behind" | "not_allowed";
  conflict?: true;
};

type Refusal = Extract<MergeChangeResult, { outcome: "refused" }>["why"];

const success = { name: "test", state: "success" };

export function codeHostContract(
  name: string,
  fixture: (scenario?: HostScenario) => CodeHostFixture,
) {
  async function opened(scenario: HostScenario) {
    const { plugin, context, connection, repository } = fixture(scenario);
    const host = plugin.host(context, connection);
    const resolved = await host.files.resolve(repository, "paws/contract");
    if (resolved.state !== "ready") throw new Error(resolved.message);
    const result = await host.changes.open({
      repository,
      branch: "paws/contract",
      expectedHead: resolved.value.commit,
      base: "main",
      title: "Contract change",
      body: "",
    });
    if (result.outcome !== "opened") throw new Error(result.outcome);
    const { ref, head, base } = result.change;
    const read = await host.state(ref, head.commit);
    if (read.outcome !== "ready") throw new Error(read.outcome);
    const merge = (change: ChangeRef = ref) =>
      host.merge({
        ready: {
          way: "merge",
          change,
          head: head.commit,
          base: base.commit,
        } as ReadyToMerge<"merge">,
        title: "Contract change",
        message: "",
      });
    return { host, repository, commit: head.commit, state: read.state, merge };
  }

  describe(`Code host contract / ${name}`, () => {
    test("the plugin registers as a code host", () => {
      const { definition } = fixture().plugin;
      const registry = createPluginRegistry([{ definition, config: {} }]);
      expect(registry.resolveInstalled("code-host", definition.name)).toEqual(definition);
    });

    test("the shared contract", async () => {
      const example = fixture();
      const checks = await runCodeHostContract(example);
      expect(checks.filter(({ ok }) => !ok)).toEqual([]);
      expect(checks).toHaveLength(example.completedSuite ? 14 : 13);
    });

    test("a host without check reports passes the contract", async () => {
      const example = fixture();
      const full = example.plugin.host(example.context, example.connection);
      const host = { ...full, checkReport: undefined };
      const plugin = { ...example.plugin, host: () => host };
      const checks = await runCodeHostContract({ ...example, plugin });
      expect(checks.filter(({ ok }) => !ok)).toEqual([]);
      expect(hostPart(host, "checkReport")).toEqual({
        state: "not_available",
        part: "checkReport",
      });
    });

    test("a part that the host lacks is not available, by name", async () => {
      const { plugin, context, connection } = fixture();
      const host = { ...plugin.host(context, connection), mergeQueue: undefined };
      expect(hostPart(host, "mergeQueue")).toEqual({ state: "not_available", part: "mergeQueue" });
    });

    test("check states are read as they are, and a new one is unknown", async () => {
      const states = ["success", "failure", "queued", "skipped", "a-new-state"];
      const checks = states.map((state) => ({ name: `check ${state}`, state }));
      const { host, repository, commit, state } = await opened({ checks });
      for (const list of [state.checks, await host.checks(repository, commit)]) {
        if (!list.known) throw new Error(list.reason);
        expect(list.value.map((check) => [check.name, check.state])).toEqual([
          ["check success", "passed"],
          ["check failure", "failed"],
          ["check queued", "queued"],
          ["check skipped", "skipped"],
          ["check a-new-state", "unknown"],
        ]);
      }
    });

    test("a repository without checks gives a known empty list", async () => {
      const { host, repository, commit, state } = await opened({});
      expect(state.checks).toEqual({ known: true, value: [] });
      expect(await host.checks(repository, commit)).toEqual({ known: true, value: [] });
    });

    test.each<[string, HostScenario]>([
      ["an error", { checks: [success], fault: "checks" }],
      ["a missing next page", { checks: [success], fault: "page" }],
      ["an empty entry", { checks: [success, null] }],
      ["a check without a name", { checks: [success, { name: null, state: "success" }] }],
    ])("%s makes the checks unknown", async (_name, scenario) => {
      const { host, repository, commit, state } = await opened(scenario);
      expect(state.checks).toMatchObject({ known: false, reason: expect.any(String) });
      expect(await host.checks(repository, commit)).toMatchObject({ known: false });
    });

    test("a required check that never reported is named", async () => {
      const { state } = await opened({ checks: [success], required: ["test", "never"] });
      expect(state.rules).toMatchObject({
        known: true,
        value: { requiredChecks: ["test", "never"] },
      });
    });

    test("refused rules are unknown", async () => {
      const { state } = await opened({ required: ["test"], fault: "rules" });
      expect(state.rules).toMatchObject({ known: false, reason: expect.any(String) });
    });

    test.each<[Refusal, HostScenario]>([
      ["queue_required", { refuses: "queue" }],
      ["checks", { checks: [{ name: "test", state: "failure" }], required: ["test"] }],
      ["behind", { refuses: "behind" }],
      ["not_allowed", { refuses: "not_allowed" }],
      ["other", { fault: "merge" }],
    ])("a refused merge says why: %s", async (why, scenario) => {
      const { merge } = await opened(scenario);
      expect(await merge()).toMatchObject({ outcome: "refused", why, message: expect.any(String) });
    });

    test.each([
      ["queued", true],
      ["failure", undefined],
    ])("a merge refused for a %s check says whether it still runs", async (state, pending) => {
      const { merge } = await opened({ checks: [{ name: "test", state }], required: ["test"] });
      const refused = await merge();
      expect(refused).toMatchObject({ outcome: "refused", why: "checks" });
      expect(refused.outcome === "refused" && refused.checkPending).toBe(pending as true);
    });

    test("a conflict isn't merged", async () => {
      const { merge, state } = await opened({ conflict: true });
      expect(state.merges).toEqual({ known: true, value: "conflict" });
      expect(await merge()).toEqual({ outcome: "conflict" });
    });
  });
}
