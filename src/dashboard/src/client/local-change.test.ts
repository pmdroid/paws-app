import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  acceptAnswer,
  acceptChange,
  askForMoreWork,
  createLocalChange,
  type LocalChange,
  parseLocalChange,
  renderLocalChange,
  type Send,
  SOURCE_MOVED_REQUEST,
} from "./local-change";
import { settleReactWork } from "./settle-react";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const answer = {
  itemId: "01J",
  baseSha: BASE,
  headSha: HEAD,
  folder: { name: "shelf", branch: "main", removed: false },
  suggestedBranch: "paws/paws-1",
  accepted: null,
  lockFile: null,
  moreWork: null,
  commitCount: 3,
  commits: [{ sha: HEAD, subject: "Add <b>labels</b>" }],
  fileCount: 2,
  files: [
    { path: "a.txt", added: 1, removed: 1 },
    { path: "logo.png", added: null, removed: null },
  ],
  diff: `diff --git a/a.txt b/a.txt
index 1..2 100644
--- a/a.txt
+++ b/a.txt
@@ -1 +1 @@
-old <i>
+new \u202Etxt.exe
`,
};
const change = (extra: object = {}): LocalChange => parseLocalChange({ ...answer, ...extra })!;

describe("the change to a local folder", () => {
  test("nothing to show means no section", () => {
    expect(parseLocalChange(null)).toBeNull();
    expect(parseLocalChange({ error: "no" })).toBeNull();
  });

  test("shows commits, files and lines as plain text, and writes out what nobody could see", () => {
    const html = renderLocalChange(change());
    expect(html).toContain("3 commits on top of <code>main</code>, 2 files");
    expect(html).toContain("Add &lt;b&gt;labels&lt;/b&gt;");
    expect(html).toContain("And 2 older commits.");
    expect(html).toContain('data-diff="del">-old &lt;i&gt;</span>');
    expect(html).toContain('data-diff="add">+new [U+202E]txt.exe</span>');
    expect(html).toContain("not a text file");
    expect(html).toContain('value="paws/paws-1"');
    expect(html).not.toContain("\u202E");
  });

  test("a change that is too large to show says so", () => {
    const html = renderLocalChange(change({ diff: null, fileCount: 400 }));
    expect(html).toContain("too large to show its lines");
    expect(html).toContain("Accept as a new branch");
  });

  test("an accepted change names its branch and offers nothing more", () => {
    const html = renderLocalChange(change({ accepted: { branch: "labels", at: 1 } }));
    expect(html).toContain("<code>labels</code>");
    expect(html).not.toContain("<form");
  });

  test("a stop halfway says that nobody knows yet, and offers the same name again", () => {
    const html = renderLocalChange(change({ accepted: { branch: "labels", at: null } }));
    expect(html).toContain("can't tell yet");
    expect(html).toContain('value="labels"');
  });

  test("a leftover lock file is named, and stays for the owner to delete", () => {
    const html = renderLocalChange(change({ lockFile: ".git/refs/heads/labels.lock" }));
    expect(html).toContain("<code>.git/refs/heads/labels.lock</code>");
    expect(html).toContain("Paws never deletes it");
  });

  test("a removed folder can't take the change, but more work can still be asked for", () => {
    const html = renderLocalChange(
      change({ folder: { name: "shelf", branch: "main", removed: true } }),
    );
    expect(html).not.toContain("data-local-change-accept>");
    expect(html).toContain("add the same folder again");
    expect(html).toContain("data-local-change-ask>");
  });

  test("more work that was asked for is linked, and is asked for once", () => {
    const html = renderLocalChange(change({ moreWork: { key: "PAWS-2", title: "Labels" } }));
    expect(html).toContain('/issues/PAWS-2"');
    expect(html).not.toContain("data-local-change-ask>");
    expect(html).toContain("data-local-change-accept>");
  });

  test("typed words stay when the section is drawn again", () => {
    const html = renderLocalChange(change(), { newBranch: "mine", message: "</textarea>Bigger" });
    expect(html).toContain('value="mine"');
    expect(html).toContain("&lt;/textarea&gt;Bigger");
  });

  test.each([
    [{ reason: "source_moved" }, "main has new commits", SOURCE_MOVED_REQUEST],
    [{ reason: "branch_exists" }, "already has a branch", undefined],
    [{ reason: "bad_name" }, "Choose another one", undefined],
    [{ reason: "outdated_review" }, "older state", undefined],
    [{ reason: "not_writable" }, "can't write to this folder", undefined],
    [{ reason: "locked", lockFile: ".git/x.lock" }, ".git/x.lock", undefined],
    [{ reason: "folder", check: { message: "It is gone." } }, "It is gone.", undefined],
  ])("a refusal %p says that nothing was written, and why", (refusal, why, message) => {
    const said = acceptAnswer({ outcome: "refused", ...refusal }, change());
    expect(said.done).toBe(false);
    expect(said.status).toStartWith("Nothing was written.");
    expect(said.status).toContain(why);
    expect(said.message).toBe(message);
  });

  test("without an answer, the page doesn't claim that nothing was written", () => {
    const said = acceptAnswer(null, change());
    expect(said.done).toBe(false);
    expect(said.status).toContain("You can safely accept again");
    expect(said.status).not.toContain("Nothing was written");
  });

  test("accepting sends the commits that the page shows", async () => {
    const sent: { path: string; init: RequestInit }[] = [];
    const send: Send = async (path, init) => {
      sent.push({ path, init });
      return Response.json({ outcome: "accepted", branch: "labels", head: HEAD });
    };
    expect(await acceptChange(send, "token", change(), "labels")).toEqual({
      ...{ done: true, status: "Accepted as labels." },
    });
    expect(sent[0]?.path).toBe("/api/work/local-change");
    expect(new Headers(sent[0]?.init.headers).get("x-paws-csrf")).toBe("token");
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      ...{ itemId: "01J", baseSha: BASE, headSha: HEAD, newBranch: "labels" },
    });
  });

  test("asking for more work goes on from the change, and shows a refusal", async () => {
    let body: unknown;
    const send: Send = async (_path, init) => {
      body = JSON.parse(String(init.body));
      return Response.json({ error: "Not now." }, { status: 409 });
    };
    expect(await askForMoreWork(send, "token", change(), "Bigger")).toEqual({
      ...{ done: false, status: "Not now." },
    });
    expect(body).toMatchObject({
      ...{ itemId: "01J", message: "Bigger", startFresh: true, continueChange: true },
    });
  });

  test("the answer to a press is brought onto the screen, and asks for the new commits", async () => {
    const before = { window: globalThis.window, document: globalThis.document, fetch };
    const window = new Window({ url: "https://paws.example.test" });
    globalThis.window = window as unknown as typeof globalThis.window;
    globalThis.document = window.document as unknown as Document;
    globalThis.fetch = (async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json({ outcome: "refused", reason: "source_moved" }, { status: 409 })
        : Response.json(answer)) as typeof fetch;
    const root = document.createElement("div");
    const seen = Promise.withResolvers<string>();
    Reflect.set(window.HTMLElement.prototype, "scrollIntoView", function (this: HTMLElement) {
      seen.resolve(this.textContent ?? "");
    });
    try {
      createLocalChange().mount(root, "01J");
      while (!root.querySelector("form")) await Bun.sleep(1);
      root
        .querySelector("[data-local-change-accept]")!
        .dispatchEvent(new window.Event("submit", { cancelable: true }) as unknown as Event);
      expect(await seen.promise).toStartWith("Nothing was written.");
      expect(root.querySelector<HTMLTextAreaElement>("[name=message]")!.value).toBe(
        SOURCE_MOVED_REQUEST,
      );
    } finally {
      await settleReactWork();
      Object.assign(globalThis, before);
      await window.happyDOM.close();
    }
  });
});
