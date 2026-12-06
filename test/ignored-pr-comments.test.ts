import { describe, expect, test } from "bun:test";
import {
  ignoredCommentBots,
  ignoredCommentMarkers,
  loadSettings,
  parseConfigToml,
  readMergeSettings,
  storedMerge,
  useMemorySettings,
  writeMergePolicy,
} from "../src/config";
import { readConfigText } from "./saved-settings";
import {
  beginImplementRun,
  bindWorkItemRepository,
  enterMergeQueue,
  insertQueuedItem,
  pendingPullComments,
  recordItemPullRequest,
} from "../src/db";
import { acceptGitHubDelivery, repositoryCommentFilter, type PullCommentFilter } from "../src/loop";
import { createFakeRepositoryConfigReader } from "../src/repository-config";
import { handleMergeSettingsRequest, type MergeSettingsOptions } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const MARKERS = ["<!-- add-pr-comment:todo-count -->", "<!-- deploy-security-proof -->"];
const POLICY = { default: { order: "queue", mainMoved: "ci" } } as const;

function fixture() {
  const configPath = tempHome();
  useMemorySettings(configPath);
  const audits: string[] = [];
  const options: MergeSettingsOptions = {
    home: configPath,
    csrfToken: "test-token",
    audit: async (_action, subject) => {
      audits.push(subject);
    },
  };
  return { options, audits };
}

function request(method = "GET", body?: unknown) {
  return new Request("http://127.0.0.1:8787/api/settings/merging", {
    method,
    headers: { "Content-Type": "application/json", "x-paws-csrf": "test-token" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("ignore_comment_markers in the merge settings", () => {
  test("parse, write back and parse again give the same lists", async () => {
    const home = tempHome();
    const path = home;
    const text = `[merge.repositories."acme/monorepo"]\npackages = []\nignore_comment_bots = ["codecov[bot]"]\nignore_comment_markers = [${MARKERS.map((marker) => JSON.stringify(marker)).join(", ")}]\n`;
    useMemorySettings(path, text);
    const first = loadSettings(path);
    const settings = readMergeSettings(first);
    expect(settings.repositories["acme/monorepo"]).toEqual({
      packages: [],
      ignoreCommentBots: ["codecov[bot]"],
      ignoreCommentMarkers: MARKERS,
    });
    expect(ignoredCommentMarkers(settings, "ACME/monorepo")).toEqual(MARKERS);
    expect(ignoredCommentMarkers(settings, "acme/web")).toEqual([]);

    await writeMergePolicy(path, { default: settings.default }, storedMerge(first));
    expect(readConfigText(path)).toContain(
      `ignore_comment_markers = ["<!-- add-pr-comment:todo-count -->", "<!-- deploy-security-proof -->"]`,
    );
    expect(readMergeSettings(loadSettings(path)).repositories).toEqual(settings.repositories);
  });

  test("an empty marker, too many markers or a repeated one is rejected with a clear message", () => {
    const table = (markers: string[]) =>
      `[merge.repositories."acme/monorepo"]\nignore_comment_markers = [${markers.map((marker) => JSON.stringify(marker)).join(", ")}]\n`;
    expect(() => parseConfigToml(table([""]))).toThrow(
      "Saved settings merge.repositories.acme/monorepo.ignore_comment_markers.0 must not be empty",
    );
    expect(() => parseConfigToml(table(["  "]))).toThrow("must not be empty");
    expect(() =>
      parseConfigToml(table(Array.from({ length: 101 }, (_, index) => `<!-- m-${index} -->`))),
    ).toThrow("lists more than 100 markers");
    expect(() => parseConfigToml(table(["<!-- a -->", "<!-- a -->"]))).toThrow(
      "lists a marker twice",
    );
    expect(() => parseConfigToml(table(["x".repeat(201)]))).toThrow("at most 200 characters");
  });
});

describe("Settings › Merging › Ignored PR comments", () => {
  test("GET returns both lists per repository and PUT saves changes to them", async () => {
    const { options, audits } = fixture();
    useMemorySettings(
      options.home,
      '[merge.repositories."acme/monorepo"]\npackages = ["apps/*"]\nignore_comment_bots = ["codecov[bot]"]\n',
    );
    const listed = { ...options, repos: ["acme/web"] };
    const view = (await (await handleMergeSettingsRequest(request(), listed))!.json()) as {
      ignoredComments: unknown;
    };
    expect(view.ignoredComments).toEqual([
      {
        repository: "acme/monorepo",
        ignoreCommentBots: ["codecov[bot]"],
        ignoreCommentMarkers: [],
      },
      {
        repository: "acme/web",
        ignoreCommentBots: expect.arrayContaining(["linear[bot]", "codecov[bot]"]),
        ignoreCommentMarkers: [],
      },
    ]);

    const saved = await handleMergeSettingsRequest(
      request("PUT", {
        ...POLICY,
        ignoredComments: [
          {
            repository: "acme/monorepo",
            ignoreCommentBots: ["codecov[bot]", " deploy-bot "],
            ignoreCommentMarkers: MARKERS,
          },
          {
            repository: "acme/web",
            ignoreCommentBots: ["linear[bot]"],
            ignoreCommentMarkers: [],
          },
        ],
      }),
      listed,
    );
    expect(saved?.status).toBe(200);
    expect(((await saved!.json()) as { ignoredComments: unknown }).ignoredComments).toEqual([
      {
        repository: "acme/monorepo",
        ignoreCommentBots: ["codecov[bot]", "deploy-bot"],
        ignoreCommentMarkers: MARKERS,
      },
      { repository: "acme/web", ignoreCommentBots: ["linear[bot]"], ignoreCommentMarkers: [] },
    ]);
    expect(readMergeSettings(loadSettings(options.home)).repositories).toEqual({
      "acme/monorepo": {
        packages: ["apps/*"],
        ignoreCommentBots: ["codecov[bot]", "deploy-bot"],
        ignoreCommentMarkers: MARKERS,
      },
      "acme/web": { packages: [], ignoreCommentBots: ["linear[bot]"] },
    });
    expect(audits).toEqual([
      "Ignored comment bots for acme/monorepo: codecov[bot] → codecov[bot], deploy-bot",
      `Ignored comment markers for acme/monorepo: none → ${MARKERS.join(", ")}`,
      expect.stringMatching(
        /^Ignored comment bots for acme\/web: .*linear\[bot\].* → linear\[bot\]$/,
      ),
    ]);

    expect((await handleMergeSettingsRequest(request("PUT", POLICY), listed))?.status).toBe(200);
    expect(
      ignoredCommentMarkers(readMergeSettings(loadSettings(options.home)), "acme/monorepo"),
    ).toEqual(MARKERS);
  });

  test("an invalid value is rejected with a field error and the settings stay unchanged", async () => {
    const { options } = fixture();
    const text = '[merge.repositories."acme/monorepo"]\npackages = []\n';
    useMemorySettings(options.home, text);
    const entry = { repository: "acme/monorepo", ignoreCommentBots: [], ignoreCommentMarkers: [] };
    for (const [lists, field, message] of [
      [{ ...entry, ignoreCommentMarkers: [""] }, "ignoreCommentMarkers", "must not be empty"],
      [
        {
          ...entry,
          ignoreCommentMarkers: Array.from({ length: 101 }, (_, index) => `<!-- m-${index} -->`),
        },
        "ignoreCommentMarkers",
        "lists more than 100 markers",
      ],
      [{ ...entry, ignoreCommentBots: ["a b"] }, "ignoreCommentBots", "must be a GitHub login"],
    ] as const) {
      const response = await handleMergeSettingsRequest(
        request("PUT", { ...POLICY, ignoredComments: [lists] }),
        options,
      );
      expect(response?.status).toBe(400);
      const body = (await response!.json()) as { error: string; field: string };
      expect(body.field).toBe(`ignoredComments.0.${field}`);
      expect(body.error).toContain(message);
      expect(body.error).not.toContain("config.toml");
      expect(readConfigText(options.home)).toBe(text);
    }
  });

  test("after a save the next comment delivery uses the new lists without a restart", async () => {
    const { options } = fixture();
    const { db, close } = await tempStore();
    await insertQueuedItem(db, { id: "eng-1", now: 1, sessionKey: "s-1" });
    await bindWorkItemRepository(db, "eng-1", {
      owner: "acme",
      repo: "monorepo",
      remoteUrl: "https://github.com/acme/monorepo.git",
    });
    await beginImplementRun(db, "eng-1", 1);
    await enterMergeQueue(db, "eng-1", {
      phase: "merge_queue",
      baseSha: "b",
      wipCommit: "h",
    });
    await recordItemPullRequest(db, {
      itemId: "eng-1",
      pullNumber: 7,
      pullUrl: null,
      openedAt: 1,
    });
    const settings = () => readMergeSettings(loadSettings(options.home));
    const filter: PullCommentFilter = {
      appId: async () => null,
      appLogin: () => null,
      ignoredComments: (repository) => ({
        bots: ignoredCommentBots(settings(), repository),
        markers: ignoredCommentMarkers(settings(), repository),
      }),
    };
    let delivery = 0;
    const comment = (id: number, author: string, body: string) =>
      acceptGitHubDelivery(
        db,
        {
          deliveryId: `d-${(delivery += 1)}`,
          event: "issue_comment",
          payload: JSON.stringify({
            action: "created",
            repository: { id: 11, name: "monorepo", owner: { login: "acme" } },
            issue: { number: 7, pull_request: {} },
            comment: { id, body, user: { login: author } },
          }),
        },
        1_000,
        filter,
      );
    const recorded = async () =>
      (await pendingPullComments(db, "eng-1")).map((row) => row.commentId);
    try {
      await comment(1, "github-actions[bot]", "<!-- deploy-security-proof -->\nResult: **PASS**");
      expect(await recorded()).toEqual([1]);

      const saved = await handleMergeSettingsRequest(
        request("PUT", {
          ...POLICY,
          ignoredComments: [
            {
              repository: "acme/monorepo",
              ignoreCommentBots: ["deploy-bot"],
              ignoreCommentMarkers: ["<!-- deploy-security-proof -->"],
            },
          ],
        }),
        options,
      );
      expect(saved?.status).toBe(200);
      await comment(2, "github-actions[bot]", "<!-- deploy-security-proof -->\nResult: **PASS**");
      await comment(3, "deploy-bot", "Deployed to staging.");
      await comment(4, "github-actions[bot]", "Result: **FAIL**");
      expect(await recorded()).toEqual([1, 4]);
    } finally {
      await close();
    }
  });
});

describe("ignored PR comments from paws.yaml", () => {
  test("merge.ignore_comment_bots and markers keep comments from the agent; no paws.yaml uses the defaults", async () => {
    const { db, close } = await tempStore();
    await insertQueuedItem(db, { id: "eng-1", now: 1, sessionKey: "s-1" });
    await bindWorkItemRepository(db, "eng-1", {
      owner: "acme",
      repo: "monorepo",
      remoteUrl: "https://github.com/acme/monorepo.git",
    });
    await beginImplementRun(db, "eng-1", 1);
    await enterMergeQueue(db, "eng-1", {
      phase: "merge_queue",
      baseSha: "b",
      wipCommit: "h",
    });
    await recordItemPullRequest(db, {
      itemId: "eng-1",
      pullNumber: 7,
      pullUrl: null,
      openedAt: 1,
    });
    const reader = createFakeRepositoryConfigReader();
    const filter: PullCommentFilter = {
      appId: async () => null,
      appLogin: () => null,
      ignoredComments: repositoryCommentFilter(reader.read),
    };
    let delivery = 0;
    const comment = (id: number, author: string, body: string) =>
      acceptGitHubDelivery(
        db,
        {
          deliveryId: `d-${(delivery += 1)}`,
          event: "issue_comment",
          payload: JSON.stringify({
            action: "created",
            repository: { id: 11, name: "monorepo", owner: { login: "acme" } },
            issue: { number: 7, pull_request: {} },
            comment: { id, body, user: { login: author } },
          }),
        },
        1_000,
        filter,
      );
    const recorded = async () =>
      (await pendingPullComments(db, "eng-1")).map((row) => row.commentId);
    try {
      // Without a paws.yaml the default bots are ignored and no marker is.
      await comment(1, "github-actions[bot]", "<!-- deploy-security-proof -->\nResult: **PASS**");
      await comment(2, "codecov[bot]", "Coverage 91%.");
      expect(await recorded()).toEqual([1]);

      reader.files.set(
        "acme/monorepo",
        [
          "version: 1",
          "merge:",
          "  ignore_comment_bots: [Deploy-Bot]",
          '  ignore_comment_markers: ["<!-- deploy-security-proof -->"]',
        ].join("\n"),
      );
      await comment(3, "github-actions[bot]", "<!-- deploy-security-proof -->\nResult: **PASS**");
      await comment(4, "deploy-bot", "Deployed to staging.");
      await comment(5, "github-actions[bot]", "Result: **FAIL**");
      // The paws.yaml list replaces the defaults.
      await comment(6, "codecov[bot]", "Coverage 90%.");
      expect(await recorded()).toEqual([1, 5, 6]);
      expect(reader.calls).toEqual(Array(6).fill("acme/monorepo"));

      // An invalid paws.yaml means the defaults again.
      reader.files.set("acme/monorepo", "version: 1\nmerge:\n  ignore_comment_bots: 3\n");
      await comment(7, "deploy-bot", "Deployed to staging.");
      await comment(8, "codecov[bot]", "Coverage 89%.");
      expect(await recorded()).toEqual([1, 5, 6, 7]);
    } finally {
      await close();
    }
  });
});
