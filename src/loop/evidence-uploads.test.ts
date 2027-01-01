import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { waitFor } from "../../test/wait-for";
import { FakeClock, JOB_KIND } from "../core";
import {
  beginImplementRun,
  getPullRequestTextSteps,
  insertQueuedItem,
  JobLoop,
  listEvidenceUploadsSteps,
  listJobs,
  recordItemPullRequest,
  retryEvidenceUploadSteps,
  saveEvidence,
  savePullRequestTextSteps,
  type EvidenceMediaType,
  type EvidenceUploadTry,
} from "../db";
import { createFakeCodeHost, type CodeHost } from "../plugins";
import {
  pullRequestEvidenceSection,
  runEvidenceUpload,
  showEvidenceUploads,
  uploadPullRequestEvidenceSteps,
} from "./evidence-uploads";
import { publishedMarker } from "./publish-change";

const HEAD = "a".repeat(40);
const REPOSITORY = "acme/widgets";
const REF = { repository: REPOSITORY, number: 1 };

type Attach = NonNullable<CodeHost["attach"]>;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const linkOf = (name: string) => `https://files.example/${name}`;
const attached: Attach = async (_ref, { name }) => ({
  state: "ready",
  value: { outcome: "attached", url: linkOf(name), id: `host-${name}` },
});

async function setup(options: { attach?: Attach | null } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "paws-evidence-uploads-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const { db, close } = await tempStore();
  cleanups.push(close);
  const clock = new FakeClock(1_700_000_000_000);
  const item = await insertQueuedItem(db, {
    id: "ENG-7",
    sessionKey: "ses_1",
    title: "Screens",
  });
  const { run } = await beginImplementRun(db, item.id, clock.now());
  await recordItemPullRequest(db, {
    itemId: item.id,
    pullNumber: REF.number,
    pullUrl: "https://fake.example/1",
    openedAt: clock.now(),
    published: { head: HEAD, line: "" },
  });

  const fake = createFakeCodeHost();
  const { remote } = fake;
  const calls: string[] = [];
  const attach = options.attach === undefined ? attached : options.attach;
  const host: CodeHost = {
    ...fake.plugin.host(fake.context, fake.connection),
    ...(attach
      ? {
          attach: async (...input: Parameters<Attach>) => {
            calls.push(input[1].name);
            return attach(...input);
          },
        }
      : {}),
  };
  const storage = { root };
  const loop = (workerId: string) => {
    const jobs = new JobLoop(db, clock, { workerId });
    jobs.register(JOB_KIND.evidenceUpload, (job, { signal }) =>
      runEvidenceUpload({
        store: db,
        job: job.payload as EvidenceUploadTry,
        storage,
        hostFor: async () => host,
        now: () => clock.now(),
        signal,
      }),
    );
    return jobs;
  };
  const jobs = loop("first");
  let created = 0;
  const evidence = {
    db,
    clock,
    remote,
    host,
    calls,
    storage,
    loop,
    itemId: item.id,
    async add(displayName: string, mediaType: EvidenceMediaType = "image/png", checkId = "proof") {
      const id = `ev-${++created}`;
      const bytes = new TextEncoder().encode(`${displayName} ${id}`);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      writeFileSync(path.join(root, id), bytes);
      await saveEvidence(db, {
        id,
        itemId: item.id,
        runId: run.id,
        checkId,
        attempt: 1,
        mediaType,
        sizeBytes: bytes.byteLength,
        sha256,
        displayName,
        headCommit: HEAD,
        createdAt: clock.now() + created,
      });
      const extension = mediaType.split("/")[1]!.replace("jpeg", "jpg");
      return { id, sha256, name: `${sha256}.${extension}` };
    },
    section: (screenshots = "", number: number | null = null) =>
      pullRequestEvidenceSection({
        store: db,
        host,
        itemId: item.id,
        ref: number === null ? null : { ...REF, number },
        storage,
        screenshots,
      }),
    async publish(body: string, shown = body) {
      const text = { title: "Add widgets", body, evidence: body };
      await db.run((q) => savePullRequestTextSteps(q, item.id, text, clock.now()));
      remote.changes[0] = {
        ref: REF,
        url: "https://fake.example/1",
        title: text.title,
        body: shown,
        state: "open",
        author: null,
        head: { branch: "paws/eng-7", commit: HEAD },
        base: { branch: "main", commit: "b".repeat(40) },
        mergeCommit: null,
        createdAt: 0,
      };
      await evidence.enqueue();
    },
    enqueue: () =>
      db.transaction((q) =>
        uploadPullRequestEvidenceSteps(q, { itemId: item.id, ref: REF }, clock.now()),
      ),
    async drain(from = jobs) {
      while ((await from.tick()) !== null);
    },
    uploads: async () =>
      (await db.run((q) => listEvidenceUploadsSteps(q, [item.id]))).toSorted((a, b) =>
        a.evidenceId.localeCompare(b.evidenceId),
      ),
    states: async () =>
      (await evidence.uploads()).map(({ evidenceId, state, attempts }) => [
        evidenceId,
        state,
        attempts,
      ]),
    retry: (id: string) => db.transaction((q) => retryEvidenceUploadSteps(q, id, clock.now())),
    body: () => remote.changes[0]!.body,
  };
  return evidence;
}

test("two pictures and one refused file give two links and one failure with its reason", async () => {
  let refusal: string | null = "GitHub answered 422";
  const f = await setup({
    attach: async (ref, file, call) =>
      file.contentType === "video/webm" && refusal
        ? { state: "refused", message: refusal }
        : attached(ref, file, call),
  });
  const wide = await f.add("Settings [wide]");
  const video = await f.add("Export", "video/webm");
  const phone = await f.add("Settings phone");
  const committed = `![Settings \\[wide\\]](https://github.example/blob/c1/${wide.name}?raw=true)`;
  await f.publish(
    `What changed\n\n${await f.section(`## Screenshots\n\n${committed}`)}\n\nBy Paws`,
  );
  await f.drain();

  expect(await f.uploads()).toMatchObject([
    { evidenceId: wide.id, state: "confirmed", url: linkOf(wide.name), error: null },
    { evidenceId: video.id, state: "failed", url: null, error: "GitHub answered 422" },
    { evidenceId: phone.id, state: "confirmed", hostId: `host-${phone.name}` },
  ]);
  const shown = (...more: string[]) =>
    [
      "What changed",
      "<!-- paws:evidence -->",
      "## Screenshots",
      `![Settings \\[wide\\]](${linkOf(wide.name)})`,
      `![Settings phone](${linkOf(phone.name)})`,
      ...more,
      "<!-- /paws:evidence -->",
      "By Paws",
    ].join("\n\n");
  expect(f.body()).toBe(shown());

  refusal = null;
  const [first, failed] = await f.uploads();
  expect(await f.retry(first!.id)).toBe(false);
  expect(await f.retry(failed!.id)).toBe(true);
  expect(await f.retry(failed!.id)).toBe(false);
  await f.drain();
  expect(f.calls).toEqual([wide.name, video.name, phone.name, video.name]);
  expect(f.body()).toBe(shown(`[Export](${linkOf(video.name)})`));
  expect((await f.db.run((q) => getPullRequestTextSteps(q, f.itemId)))?.body).toBe(f.body());
});

test("publishing again uploads only new files and keeps the links", async () => {
  const f = await setup();
  const first = await f.add("Settings");
  await f.publish(await f.section());
  await f.drain();
  const again = await f.section("", REF.number);
  expect(again).toBe(f.body());
  expect(await f.section("", 2)).toBe("<!-- paws:evidence -->\n\n<!-- /paws:evidence -->");

  const later = await f.add("Settings");
  await f.publish(await f.section("", REF.number));
  await f.drain();
  expect(f.calls).toEqual([first.name, later.name]);
  expect(f.body()).toContain(linkOf(later.name));
  expect(f.body()).not.toContain(linkOf(first.name));
});

test("an upload without a clear answer is uncertain and is not sent again", async () => {
  const f = await setup({
    attach: async (ref, file, call) => {
      if (f.calls.length === 1) throw new Error("socket closed");
      if (f.calls.length === 2)
        return { state: "ready", value: { outcome: "unknown", message: "GitHub answered 502" } };
      return attached(ref, file, call);
    },
  });
  for (const name of ["one", "two", "three"]) await f.add(name);
  await f.publish(await f.section());
  await f.drain();
  await f.enqueue();
  await f.drain();
  expect(f.calls).toHaveLength(3);
  const uploads = await f.uploads();
  expect(uploads.map(({ state, error }) => [state, error])).toEqual([
    ["uncertain", "socket closed"],
    ["uncertain", "GitHub answered 502"],
    ["confirmed", null],
  ]);
  expect(await f.retry(uploads[0]!.id)).toBe(false);
});

test("a restart in the middle sends only the files that are left", async () => {
  const answer = Promise.withResolvers<void>();
  const f = await setup({
    attach: async (ref, file, call) => {
      if (f.calls.length === 2) await answer.promise;
      return attached(ref, file, call);
    },
  });
  const files = [await f.add("one"), await f.add("two"), await f.add("three")];
  await f.publish(await f.section());
  const gone = f.loop("gone");
  await gone.tick();
  const lost = gone.tick();
  await waitFor(() => f.calls.length === 2);
  expect((await f.states())[1]).toEqual([files[1]!.id, "sending", 1]);

  f.clock.advance(60 * 60_000);
  await f.drain(f.loop("next"));
  expect(f.calls).toEqual(files.map(({ name }) => name));
  expect(await f.states()).toEqual([
    [files[0]!.id, "confirmed", 1],
    [files[1]!.id, "uncertain", 1],
    [files[2]!.id, "confirmed", 1],
  ]);
  expect(f.body()).not.toContain(linkOf(files[1]!.name));

  answer.resolve();
  await lost;
  expect((await f.states())[1]).toEqual([files[1]!.id, "confirmed", 1]);
  expect(f.calls).toHaveLength(3);
});

test("a file that is too large and a host without attachments are not supported", async () => {
  const large = await setup({
    attach: async () => ({
      state: "ready",
      value: { outcome: "unsupported", message: "over the limit" },
    }),
  });
  await large.add("huge");
  const before = await large.section();
  await large.publish(before);
  await large.drain();
  expect(await large.uploads()).toMatchObject([{ state: "unsupported", error: "over the limit" }]);
  expect(large.body()).toBe(before);

  const plain = await setup({ attach: null });
  await plain.add("Settings");
  expect(await plain.section("## Screenshots")).toBe("## Screenshots");
  await plain.publish("## Screenshots");
  await plain.drain();
  expect(await plain.uploads()).toMatchObject([{ state: "unsupported" }]);
  expect(plain.body()).toBe("## Screenshots");
});

test("every current file is uploaded, more than 20 of them, without rejected and replaced ones and reports", async () => {
  const f = await setup();
  const rejected = await f.add("Rejected");
  await seed(f.db, (q) =>
    q.orm.insert(q.t.visualReview).values({
      questionId: "q-1",
      itemId: f.itemId,
      checkId: "proof",
      evidenceIds: [rejected.id],
      createdAt: f.clock.now(),
      kind: "review",
      outcome: "changes_requested",
    }),
  );
  const replaced = await f.add("Screen 0");
  const report = await f.add("Report", "application/json");
  const files = [];
  for (let index = 0; index < 25; index++) files.push(await f.add(`Screen ${index}`));
  await f.publish(await f.section());
  await f.drain();
  expect((await f.uploads()).map(({ state }) => state)).toEqual(files.map(() => "confirmed"));
  expect(f.calls.toSorted()).toEqual(files.map(({ name }) => name).toSorted());
  for (const { name } of files) expect(f.body()).toContain(linkOf(name));
  for (const { name } of [replaced, report]) expect(f.calls).not.toContain(name);
});

test("the last answer about a file decides whether it is uploaded", async () => {
  const f = await setup();
  const approved = await f.add("Approved later");
  const unanswered = await f.add("Asked again after the base moved");
  const refused = await f.add("Refused last");
  const show = [{ kind: "preview" as const, title: "Live preview" }];
  const approval = { question: "Does this look right?", show, digest: "d" };
  const answers = [
    { file: approved, outcome: "changes_requested" },
    { file: approved, outcome: "accepted" },
    { file: unanswered, outcome: "stale" },
    { file: refused, outcome: "accepted" },
    { file: refused, outcome: "changes_requested" },
  ] as const;
  await seed(f.db, (q) =>
    q.orm.insert(q.t.visualReview).values(
      answers.map(({ file, outcome }, index) => ({
        questionId: `q-${index}`,
        itemId: f.itemId,
        checkId: "look",
        evidenceIds: [file.id],
        createdAt: index,
        answeredAt: 10 + index,
        kind: "review" as const,
        outcome,
        approval,
      })),
    ),
  );
  await f.publish(await f.section());
  await f.drain();
  expect(f.calls.toSorted()).toEqual([approved.name, unanswered.name].toSorted());
});

test("a file name can't end the section that Paws keeps for its links", async () => {
  const f = await setup();
  const { name } = await f.add("Shot <!-- /paws:evidence -->");
  await f.publish(await f.section());
  await f.drain();
  await f.enqueue();
  await f.drain();
  expect(f.body().split(linkOf(name))).toHaveLength(2);
  expect(f.body().split("<!-- /paws:evidence -->")).toHaveLength(2);
});

test("the text a person wrote stays as it is", async () => {
  const f = await setup();
  const { name } = await f.add("Settings");
  const section = await f.section();
  const mine = "My words\r\n\r\n![Settings](mine.png)\r\n";
  await f.publish(section, `${mine}${section.replaceAll("\n", "\r\n")}\r\n- [x] checked`);
  await f.drain();
  expect(f.body()).toStartWith(`${mine}<!-- paws:evidence -->`);
  expect(f.body()).toEndWith("<!-- /paws:evidence -->\r\n- [x] checked");
  expect(f.body()).toContain(`![Settings](${linkOf(name)})`);

  f.remote.changes[0] = { ...f.remote.changes[0]!, body: "A person replaced everything" };
  await showEvidenceUploads({
    store: f.db,
    host: f.host,
    itemId: f.itemId,
    ref: REF,
    now: f.clock.now(),
  });
  expect(f.body()).toBe("A person replaced everything");
});

test("a pull request a person opened gets the links in Paws' own comment only", async () => {
  const f = await setup();
  await seed(f.db, (q) =>
    q.orm
      .insert(q.t.workItemLinkedPull)
      .values({ itemId: f.itemId, number: 1, headBranch: "theirs", headSha: HEAD }),
  );
  const { name } = await f.add("Settings");
  const section = await f.section();
  await f.publish(section, `Their own text\n\n${section}`);
  await f.host.changes.comment(REF, `Older report\n\n${section}`);
  await f.host.changes.comment(REF, `Report\n\n${section}\n\n${publishedMarker(HEAD)}`);
  await f.drain();
  expect(f.body()).toBe(`Their own text\n\n${section}`);
  const [older, current] = f.remote.comments.get(1)!;
  expect(older!.body).toBe(`Older report\n\n${section}`);
  expect(current!.body).toContain(`![Settings](${linkOf(name)})`);
});

test("a file that is gone from storage fails without a call to the host", async () => {
  const f = await setup();
  const { id } = await f.add("Settings");
  await f.publish(await f.section());
  rmSync(path.join(f.storage.root, id));
  await f.drain();
  expect(await f.states()).toEqual([[id, "failed", 1]]);
  expect(f.calls).toEqual([]);
  expect((await listJobs(f.db)).every(({ status }) => status === "done")).toBe(true);
});
