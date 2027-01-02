import { FAILURE } from "./check-output";
const PAGE = 150;
type Viewport = {
  start: number;
  follow: boolean;
  top: number;
  left: number;
};
type Position = Viewport & {
  query: string;
  beforeSearch?: Viewport;
  paused?: string;
};

function renderLine(text: string, index: number, pattern: RegExp | null) {
  const row = document.createElement("span");
  row.dataset.line = String(index + 1);
  if (FAILURE.test(text)) row.className = "bad";
  else if (/^\s*Expected:/i.test(text)) row.className = "good";
  else if (/^\s*Received:/i.test(text)) row.className = "bad";
  else if (/^\s*(✓|✔|\(pass\)|PASS\b)/.test(text)) row.className = "good";
  const match = pattern?.exec(text);
  if (match) {
    const mark = document.createElement("mark");
    mark.textContent = match[0];
    row.append(text.slice(0, match.index), mark, text.slice(match.index + match[0].length));
  } else row.textContent = text || " ";
  return row;
}

// Why: React replaces the issue markup on each snapshot. Keep just the open streams, including a frozen live tail while reading older lines.
export function createCheckReaders() {
  let saved = new Map<string, Position>();
  return (root: Element) => {
    const active = new Map<string, Position>();
    // Why: Switching to the other stream should keep the search and page until the check closes.
    for (const terminal of root.querySelectorAll<HTMLElement>("[data-inactive-reader]")) {
      const key = terminal.dataset.inactiveReader!;
      const position = saved.get(key);
      if (position) active.set(key, position);
    }
    for (const box of root.querySelectorAll<HTMLElement>(".check-reader")) {
      const key = box.dataset.reader! + ":" + box.dataset.live;
      const live = box.dataset.live === "true";
      const previous = saved.get(key);
      const pos = previous ?? { query: "", start: 0, follow: live, top: 0, left: 0 };
      active.set(key, pos);
      const log = box.querySelector("pre")!;
      // Why: Rebuilding short logs from textContent would lose ANSI colors when search is cleared.
      const compact = log.hasAttribute("data-compact") ? Array.from(log.childNodes) : null;
      const source = log.textContent ?? "";
      const input = box.querySelector("input")!;
      const failure = box.querySelector<HTMLButtonElement>("[data-output=failure]")!;
      let lines = (pos.paused ?? source).replace(/\n$/, "").split("\n");
      let failureAt = lines.findIndex((line) => FAILURE.test(line));
      if (!previous && !compact && box.dataset.failed === "true" && failureAt >= 0)
        pos.start = failureAt;
      failure.hidden = !!compact || failureAt < 0;
      input.value = pos.query;
      const button = (action: string) =>
        box.querySelector<HTMLButtonElement>('[data-output="' + action + '"]')!;
      const pause = button("pause");
      const clear = button("clear");
      const footer = box.querySelector<HTMLElement>(".reader-footer")!;
      const status = box.querySelector<HTMLElement>("[data-follow-status]")!;
      const range = box.querySelector<HTMLElement>("[data-range]")!;
      const update = () => {
        clear.hidden = !pos.query;
        footer.hidden = !!compact && !pos.query.trim();
        status.textContent = !live ? "" : pos.follow ? "Live" : "Paused";
        status.toggleAttribute("data-paused", !pos.follow);
        if (pause) {
          pause.textContent = pos.follow ? "Pause" : "Resume";
          pause.title = pos.follow ? "Pause auto-scroll" : "Follow latest output";
        }
        button("latest").disabled = pos.follow;
      };
      function hold() {
        if (live) pos.paused ??= source;
        pos.follow = false;
        update();
      }
      function draw(restore = false) {
        const term = pos.query.trim();
        const pattern = term ? new RegExp(term.replace(/[.*+?^$()|[\]\\]/g, "\\$&"), "i") : null;
        const matches: number[] = [];
        if (pattern)
          lines.forEach((line, i) => {
            if (pattern.test(line)) matches.push(i);
          });
        const size = term ? matches.length : lines.length;
        if (pos.follow) pos.start = Math.max(0, size - PAGE);
        else if (pos.start >= size) pos.start = Math.max(0, size - PAGE);
        const end = Math.min(pos.start + PAGE, size);
        const fragment = document.createDocumentFragment();
        if (compact && !term) fragment.append(...compact);
        else {
          for (let i = pos.start; i < end; i++) {
            const index = term ? matches[i]! : i;
            fragment.append(renderLine(lines[index]!, index, pattern));
          }
        }
        if (!size) fragment.append("No matching lines");
        log.replaceChildren(fragment);
        log.scrollTop = pos.follow ? log.scrollHeight : restore ? pos.top : 0;
        log.scrollLeft = restore ? pos.left : 0;
        range.textContent =
          (size && (!term || size > PAGE) ? String(pos.start + 1) + "–" + end + " of " : "") +
          size.toLocaleString("en-US") +
          (term ? (size === 1 ? " matching line" : " matching lines") : " lines");
        button("previous").disabled = pos.start === 0;
        button("next").disabled = end === size;
        update();
      }
      function latest() {
        delete pos.paused;
        lines = source.replace(/\n$/, "").split("\n");
        failureAt = lines.findIndex((line) => FAILURE.test(line));
        failure.hidden = failureAt < 0;
        delete pos.beforeSearch;
        pos.query = input.value = "";
        pos.follow = true;
        draw();
      }
      function search() {
        pos.query = input.value;
        if (!pos.query.trim()) {
          const viewport = pos.beforeSearch;
          delete pos.beforeSearch;
          if (viewport?.follow) return latest();
          if (viewport) Object.assign(pos, viewport);
          draw(true);
          return;
        }
        pos.beforeSearch ??= {
          start: pos.start,
          follow: pos.follow,
          top: log.scrollTop,
          left: log.scrollLeft,
        };
        hold();
        pos.start = 0;
        draw();
      }
      input.oninput = search;
      clear.onclick = () => {
        input.value = "";
        search();
        input.focus({ preventScroll: true });
      };
      input.onkeydown = (event) => {
        if (event.key === "Escape" && input.value && !event.isComposing) {
          event.preventDefault();
          clear.click();
        }
      };
      log.onscroll = () => {
        pos.top = log.scrollTop;
        pos.left = log.scrollLeft;
        if (pos.follow && log.scrollHeight - log.clientHeight - log.scrollTop > 12) hold();
      };
      failure.onclick = () => {
        hold();
        delete pos.beforeSearch;
        pos.query = input.value = "";
        pos.start = failureAt;
        draw();
        log.focus({ preventScroll: true });
      };
      button("previous").onclick = () => {
        hold();
        pos.start = Math.max(0, pos.start - PAGE);
        draw();
      };
      button("next").onclick = () => {
        hold();
        pos.start += PAGE;
        draw();
      };
      button("latest").onclick = latest;
      if (pause) pause.onclick = () => (pos.follow ? hold() : latest());
      const save = button("save");
      if (save)
        save.onclick = () => {
          const link = document.createElement("a");
          link.href = URL.createObjectURL(new Blob([source], { type: "text/plain" }));
          link.download = "check-output.log";
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        };
      draw(true);
    }
    saved = active;
  };
}
