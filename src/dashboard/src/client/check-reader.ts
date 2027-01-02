import { FAILURE } from "./check-output";
const PAGE = 150;
type Position = {
  query: string;
  start: number;
  follow: boolean;
  top: number;
  left: number;
  paused?: string;
};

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
      const source = log.textContent ?? "";
      const input = box.querySelector("input")!;
      const failure = box.querySelector<HTMLButtonElement>("[data-output=failure]")!;
      let lines = (pos.paused ?? source).replace(/\n$/, "").split("\n");
      let failureAt = lines.findIndex((line) => FAILURE.test(line));
      if (!previous && box.dataset.failed === "true" && failureAt >= 0) pos.start = failureAt;
      failure.hidden = failureAt < 0;
      input.value = pos.query;
      const button = (action: string) =>
        box.querySelector<HTMLButtonElement>('[data-output="' + action + '"]')!;
      const pause = button("pause");
      const status = box.querySelector<HTMLElement>("[data-follow-status]")!;
      const range = box.querySelector<HTMLElement>("[data-range]")!;
      const update = () => {
        status.textContent = !live ? "" : pos.follow ? "Live" : pos.query ? "Search" : "Paused";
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
        const term = pos.query.trim().toLowerCase();
        const matches: number[] = [];
        if (term)
          lines.forEach((line, i) => {
            if (line.toLowerCase().includes(term)) matches.push(i);
          });
        const size = term ? matches.length : lines.length;
        if (pos.follow) pos.start = Math.max(0, size - PAGE);
        else if (pos.start >= size) pos.start = Math.max(0, size - PAGE);
        const end = Math.min(pos.start + PAGE, size);
        const fragment = document.createDocumentFragment();
        for (let i = pos.start; i < end; i++) {
          const index = term ? matches[i]! : i;
          const row = document.createElement("span");
          row.dataset.line = String(index + 1);
          const text = lines[index]!;
          if (FAILURE.test(text)) row.className = "bad";
          else if (/^\s*Expected:/i.test(text)) row.className = "good";
          else if (/^\s*Received:/i.test(text)) row.className = "bad";
          else if (/^\s*(✓|✔|\(pass\)|PASS\b)/.test(text)) row.className = "good";
          row.textContent = text || " ";
          fragment.append(row);
        }
        if (!size) fragment.append("No matching lines");
        log.replaceChildren(fragment);
        log.scrollTop = pos.follow ? log.scrollHeight : restore ? pos.top : 0;
        log.scrollLeft = restore ? pos.left : 0;
        range.textContent =
          (size ? String(pos.start + 1) + "–" + end + " of " : "") +
          size.toLocaleString("en-US") +
          (term ? " matches" : " lines");
        button("previous").disabled = pos.start === 0;
        button("next").disabled = end === size;
        update();
      }
      function latest() {
        delete pos.paused;
        lines = source.replace(/\n$/, "").split("\n");
        failureAt = lines.findIndex((line) => FAILURE.test(line));
        failure.hidden = failureAt < 0;
        pos.query = input.value = "";
        pos.follow = true;
        draw();
      }
      input.oninput = () => {
        hold();
        pos.query = input.value;
        pos.start = 0;
        draw();
      };
      log.onscroll = () => {
        pos.top = log.scrollTop;
        pos.left = log.scrollLeft;
        if (pos.follow && log.scrollHeight - log.clientHeight - log.scrollTop > 12) hold();
      };
      failure.onclick = () => {
        hold();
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
