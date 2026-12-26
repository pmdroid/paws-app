import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { feedFold } from "./issue-feed";
import { routeHref } from "./route";
import { renderMarkup } from "./theme";

const LOCAL_CHANGE_API_PATH = "/api/work/local-change";

export type LocalChange = {
  itemId: string;
  baseSha: string;
  headSha: string;
  folder: { name: string; branch: string; removed: boolean };
  suggestedBranch: string;
  accepted: { branch: string; at: number | null } | null;
  lockFile: string | null;
  moreWork: { key: string; title: string } | null;
  commitCount: number;
  commits: { sha: string; subject: string }[];
  fileCount: number;
  files: { path: string; added: number | null; removed: number | null }[];
  diff: string | null;
};

export type Typed = { newBranch?: string; message?: string };

const timestamp = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });
const FEW_FILES = 5;

export const SOURCE_MOVED_REQUEST =
  "The branch has new commits. Bring them into this change and check that it still works.";

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const count = (value: unknown): number => (typeof value === "number" ? value : 0);
const countOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null);
const rows = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(record).filter((entry) => entry !== null) : [];

export function parseLocalChange(body: unknown): LocalChange | null {
  const value = record(body);
  const folder = record(value?.["folder"]);
  if (!value || !folder || !text(value["headSha"]) || !text(value["baseSha"])) return null;
  const accepted = record(value["accepted"]);
  const moreWork = record(value["moreWork"]);
  return {
    itemId: text(value["itemId"]),
    baseSha: text(value["baseSha"]),
    headSha: text(value["headSha"]),
    folder: {
      name: text(folder["name"]),
      branch: text(folder["branch"]),
      removed: folder["removed"] === true,
    },
    suggestedBranch: text(value["suggestedBranch"]),
    accepted: accepted && { branch: text(accepted["branch"]), at: countOrNull(accepted["at"]) },
    lockFile: textOrNull(value["lockFile"]),
    moreWork: moreWork && { key: text(moreWork["key"]), title: text(moreWork["title"]) },
    commitCount: count(value["commitCount"]),
    commits: rows(value["commits"]).map((commit) => ({
      sha: text(commit["sha"]),
      subject: text(commit["subject"]),
    })),
    fileCount: count(value["fileCount"]),
    files: rows(value["files"]).map((file) => ({
      path: text(file["path"]),
      added: countOrNull(file["added"]),
      removed: countOrNull(file["removed"]),
    })),
    diff: textOrNull(value["diff"]),
  };
}

/* Security: A character that nobody sees, or that turns the reading direction, could make a line
 * look like another one to the person who decides about it. So the page writes it out.
 */
const shown = (value: string): string =>
  esc(
    value.replace(
      /[^\P{C}\t\n]|[\u2028\u2029\u115f\u1160\u3164\uffa0]/gu,
      (hidden) => `[U+${hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`,
    ),
  );

const plural = (many: number, one: string) => `${many} ${one}${many === 1 ? "" : "s"}`;

function diffLines(section: string): string {
  let inHunk = false;
  return section
    .replace(/\n$/, "")
    .split("\n")
    .slice(1)
    .filter((line) => !line.startsWith("index "))
    .map((line) => {
      if (line.startsWith("@@")) inHunk = true;
      const change = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "same";
      const kind = line.startsWith("@@") ? "hunk" : inHunk ? change : "file";
      return `<span class="issue-feed-diff" data-diff="${kind}">${shown(line)}</span>`;
    })
    .join("");
}

function fileList(change: LocalChange): string {
  const sections = change.diff?.split(/^(?=diff --git )/m).filter(Boolean) ?? [];
  const more = change.fileCount - change.files.length;
  const note =
    change.diff === null
      ? "The change is too large to show its lines here. Accepting adds a branch and changes no file that you have open, so you can read it there first."
      : more > 0
        ? `And ${plural(more, "more file")}.`
        : "";
  const files = change.files.map((file, index) => {
    const lines =
      file.added === null || file.removed === null
        ? "not a text file"
        : `+${file.added} −${file.removed}`;
    const section = sections[index];
    return section === undefined
      ? `<p class="local-change-file"><span>${shown(file.path)}</span> <small class="issue-meta">${lines}</small></p>`
      : feedFold({
          label: shown(file.path),
          detail: lines,
          content: `<pre tabindex="0">${diffLines(section)}</pre>`,
          open: change.files.length <= FEW_FILES,
        });
  });
  return `${files.join("")}${note ? `<p class="issue-meta">${note}</p>` : ""}`;
}

function outcome(change: LocalChange): string {
  const { accepted, folder, lockFile } = change;
  const lock = lockFile
    ? `<p data-local-change-lock>Git stopped halfway once and left <code>${shown(lockFile)}</code> in the folder. If no other program is using Git there, delete that file yourself. Paws never deletes it.</p>`
    : "";
  if (accepted && accepted.at !== null)
    return `<p data-local-change-accepted>You accepted this change on ${esc(timestamp.format(new Date(accepted.at)))}. It is in ${shown(folder.name)} as the branch <code>${shown(accepted.branch)}</code>. The branch and files that you had open stayed as they were.</p>${lock}`;
  const pending = accepted
    ? `<p data-local-change-pending>Paws stopped while it added <code>${shown(accepted.branch)}</code>, and can't tell yet whether the branch has this change. Accept it again to find out, or look at that branch and choose another name.</p>`
    : "";
  const removed = folder.removed
    ? `<p data-local-change-removed>This folder was removed from Paws, so Paws doesn't open it. To accept the change, add the same folder again under New work.</p>`
    : "";
  return `${pending}${lock}${removed}`;
}

function forms(change: LocalChange, typed: Typed): string {
  const accepted = change.accepted !== null && change.accepted.at !== null;
  const more = change.moreWork
    ? `<p data-local-change-more-work>You asked for more work on this change: <a href="${esc(routeHref({ view: "issues", id: change.moreWork.key }))}">${esc(change.moreWork.key)}</a> ${shown(change.moreWork.title)}</p>`
    : "";
  if (accepted) return more;
  const name = typed.newBranch ?? change.accepted?.branch ?? change.suggestedBranch;
  const accept = change.folder.removed
    ? ""
    : `<form data-local-change-accept>
        <label class="field"><span>Name of the new branch</span><input name="newBranch" required maxlength="255" autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(name)}" aria-describedby="local-change-hint" /></label>
        <p class="muted" id="local-change-hint">Paws adds this branch to ${shown(change.folder.name)} with exactly the commits above. It changes no other branch and no file.</p>
        <div class="row wrap"><button type="submit" class="btn primary">Accept as a new branch</button></div>
      </form>`;
  const ask = change.moreWork
    ? ""
    : `<form data-local-change-ask>
        <label class="field"><span>Ask for more work</span><textarea name="message" rows="3" required maxlength="10000" placeholder="What should be different?">${esc(typed.message ?? "")}</textarea></label>
        <p class="muted">The agent goes on from this change. You then review both together.</p>
        <div class="row wrap"><button type="submit" class="btn">Ask for more work</button></div>
      </form>`;
  return `${more}${accept}${ask}`;
}

export function renderLocalChange(change: LocalChange, typed: Typed = {}): string {
  const older = change.commitCount - change.commits.length;
  const commits = change.commits
    .map(
      ({ sha, subject }) =>
        `<li><code>${esc(sha.slice(0, 7))}</code> <span>${shown(subject)}</span></li>`,
    )
    .join("");
  return `<section class="issue-line-section local-change" aria-labelledby="local-change-heading">
    <h2 id="local-change-heading">Change to ${shown(change.folder.name)}</h2>
    <p class="issue-meta">${plural(change.commitCount, "commit")} on top of <code>${shown(change.folder.branch)}</code>, ${plural(change.fileCount, "file")}. The final checks passed.</p>
    ${outcome(change)}
    <ol role="list" class="local-change-commits" data-local-change-commits>${commits}</ol>
    ${older > 0 ? `<p class="issue-meta">And ${plural(older, "older commit")}.</p>` : ""}
    <div data-local-change-files>${fileList(change)}</div>
    ${forms(change, typed)}
    <p data-local-change-status role="status" aria-live="polite"></p>
  </section>`;
}

export type Answer = { done: boolean; status: string; message?: string };

const REFUSALS: Record<string, string> = {
  bad_name: "Git can't use this name for a branch. Choose another one.",
  branch_exists: "The folder already has a branch, tag or folder of branches with this name.",
  outdated_review: "This page showed an older state of the change. Look at it again.",
  not_writable:
    "Paws can't write to this folder. Give the user that runs Paws the right to write in its .git folder. In a container, mount the folder so that it can be written to.",
};

/* Invariant: What the answer means for the owner. Nothing was written, unless `done`. */
export function acceptAnswer(body: unknown, change: LocalChange): Answer {
  const answer = record(body);
  if (answer?.["outcome"] === "accepted")
    return { done: true, status: `Accepted as ${text(answer["branch"])}.` };
  const reason = text(answer?.["reason"]);
  const refused = (why: string, message?: string): Answer => ({
    done: false,
    status: `Nothing was written. ${why}`,
    ...(message === undefined ? {} : { message }),
  });
  if (reason === "source_moved")
    return refused(
      `${change.folder.branch} has new commits since this work started. Ask for more work, so that the agent brings them in and the checks run again.`,
      SOURCE_MOVED_REQUEST,
    );
  if (reason === "locked")
    return refused(
      `Git's lock file ${text(answer?.["lockFile"])} is in the folder. Wait until the other program is done. If none is using Git there, delete that file yourself.`,
    );
  if (reason === "folder") {
    const why = text(record(answer?.["check"])?.["message"]);
    return refused(why || "Paws can't use the folder as it is now.");
  }
  if (REFUSALS[reason]) return refused(REFUSALS[reason]);
  // Why: Without an answer nobody knows whether the branch was written. Accepting twice is safe.
  return {
    done: false,
    status:
      text(answer?.["error"]) ||
      "Paws didn't answer. The branch may be there already. You can safely accept again.",
  };
}

export type Send = (path: string, init: RequestInit) => Promise<Response>;

async function post(send: Send, csrf: string, path: string, body: unknown) {
  try {
    const response = await send(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paws-csrf": csrf },
      body: JSON.stringify(body),
    });
    return { ok: response.ok, body: (await response.json().catch(() => null)) as unknown };
  } catch (error) {
    journalCaught(error, "local-change.send", null);
    return { ok: false, body: null };
  }
}

/* Security: Accepts the commits that the page shows, so a newer change is refused, not accepted. */
export async function acceptChange(
  send: Send,
  csrf: string,
  change: LocalChange,
  newBranch: string,
): Promise<Answer> {
  const { itemId, baseSha, headSha } = change;
  const { body } = await post(send, csrf, LOCAL_CHANGE_API_PATH, {
    ...{ itemId, baseSha, headSha, newBranch },
  });
  return acceptAnswer(body, change);
}

export async function askForMoreWork(
  send: Send,
  csrf: string,
  change: LocalChange,
  message: string,
): Promise<Answer> {
  const { ok, body } = await post(send, csrf, "/api/session/messages", {
    ...{ itemId: change.itemId, message, requestId: crypto.randomUUID() },
    ...{ startFresh: true, continueChange: true },
  });
  return ok
    ? { done: true, status: "Asked for more work. It shows up here in a moment." }
    : {
        done: false,
        status: text(record(body)?.["error"]) || "Could not reach Paws. Try again.",
      };
}

const FRESH_MS = 5_000;

export function createLocalChange() {
  let item: string | null = null;
  let root: HTMLElement | null = null;
  let current: LocalChange | null = null;
  let loadedAt = 0;
  let request: AbortController | undefined;
  let status = "";
  let typed: Typed = {};
  let busy = false;
  // Why: A repaint of the page keeps what the owner typed, opened and scrolled to.
  let drawn: { key: string; into: HTMLElement } | null = null;

  function say(line: string): void {
    status = line;
    const target = root?.querySelector<HTMLElement>("[data-local-change-status]");
    if (target) target.textContent = line;
  }

  function paint(): void {
    if (!root) return;
    root.hidden = current === null;
    if (current === null) return;
    const key = JSON.stringify([current, busy]);
    if (drawn?.key === key) {
      if (drawn.into !== root) root.replaceChildren(...drawn.into.childNodes);
      drawn = { key, into: root };
      return;
    }
    drawn = { key, into: root };
    renderMarkup(root, renderLocalChange(current, typed));
    for (const control of root.querySelectorAll<HTMLButtonElement>("button[type=submit]"))
      control.disabled = busy;
    say(status);
    root.querySelector("[data-local-change-accept]")?.addEventListener("submit", (event) => {
      event.preventDefault();
      void submit("Accepting…", (change, csrf) =>
        acceptChange(fetchPath, csrf, change, typed.newBranch?.trim() || change.suggestedBranch),
      );
    });
    root.querySelector("[data-local-change-ask]")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const message = typed.message?.trim();
      if (message)
        void submit("Asking…", (change, csrf) => askForMoreWork(fetchPath, csrf, change, message));
    });
    root.querySelector<HTMLInputElement>("[name=newBranch]")?.addEventListener("input", (event) => {
      typed = { ...typed, newBranch: (event.currentTarget as HTMLInputElement).value };
    });
    root.querySelector<HTMLElement>("[name=message]")?.addEventListener("input", (event) => {
      typed = { ...typed, message: (event.currentTarget as HTMLTextAreaElement).value };
    });
  }

  const fetchPath: Send = (path, init) => fetch(path, init);

  async function load(itemId: string): Promise<void> {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    loadedAt = Date.now();
    try {
      const response = await fetch(
        `${LOCAL_CHANGE_API_PATH}?${new URLSearchParams({ item: itemId })}`,
        { cache: "no-store", headers: { Accept: "application/json" }, signal },
      );
      if (!response.ok) return;
      const next = parseLocalChange(await response.json());
      if (signal.aborted || item !== itemId) return;
      current = next;
      paint();
    } catch (cause) {
      if (!signal.aborted) journalCaught(cause, "local-change.load", itemId);
    }
  }

  async function submit(
    line: string,
    act: (change: LocalChange, csrf: string) => Promise<Answer>,
  ): Promise<void> {
    const change = current;
    const itemId = item;
    if (!change || !itemId || busy) return;
    busy = true;
    say(line);
    paint();
    const answer = await act(change, readCsrfToken(document));
    busy = false;
    if (item !== itemId) return;
    if (answer.done) typed = {};
    else if (answer.message !== undefined && !typed.message?.trim())
      typed = { ...typed, message: answer.message };
    status = answer.status;
    drawn = null;
    paint();
    await load(itemId);
    // Why: On a phone the answer is below the screen when the owner presses the first button.
    if (item === itemId)
      root
        ?.querySelector<HTMLElement>("[data-local-change-status]")
        ?.scrollIntoView({ block: "nearest" });
  }

  return {
    mount(element: HTMLElement | null, itemId: string | null): void {
      root = element;
      if (itemId !== item) {
        request?.abort();
        item = itemId;
        current = null;
        drawn = null;
        status = "";
        typed = {};
        if (itemId !== null && element !== null) void load(itemId);
      } else if (itemId !== null && element !== null && Date.now() - loadedAt > FRESH_MS)
        void load(itemId);
      paint();
    },
  };
}
