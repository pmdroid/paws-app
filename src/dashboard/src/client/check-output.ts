import { ArrowDown, ArrowUp, Download, Search } from "lucide-react";
import { issueIcon } from "./issue-icons";
import { esc } from "./format";
import { stripAnsi } from "./ansi";

export function testProgress(text: string) {
  // Why: A runner may provide only the tail. Counting visible passes would invent a total.
  const match = Array.from(
    stripAnsi(text).matchAll(/^\s*(\d+) (?:of|\/) (\d+) tests? (?:complete|completed|run)\b/gim),
  ).at(-1);
  if (!match) return "";
  const count = Number(match[1]),
    total = Number(match[2]);
  if (!Number.isSafeInteger(total) || total < 1 || count > total) return "";
  return `<div class="check-counts"><progress aria-label="Tests completed" max="${total}" value="${count}"></progress><span>${count} of ${total} tests complete</span><b>${Math.floor((100 * count) / total)}%</b></div>`;
}

export function checkOutput(key: string, text: string, name: string, live: boolean, wrap = true) {
  const button = (action: string, label: string, icon: string) =>
    `<button type="button" data-output="${action}" title="${label}" aria-label="${label}">${icon}</button>`;
  const controls = live
    ? `<button type="button" data-output="pause">Pause</button>${button("save", "Download available output", issueIcon(Download))}`
    : "";
  return `<div class="check-reader" data-reader="${esc(key)}" data-live="${live}" data-wrap="${wrap}">
   <button type="button" data-output="failure" hidden>Jump to failure ↓</button>
   <div class="reader-controls"><span data-follow-status></span><label>${issueIcon(Search)}<input id="find-${encodeURIComponent(key)}" type="search" autocomplete="off" placeholder="Find in log" aria-label="Search ${esc(name)}"/></label>${controls}</div>
   <pre tabindex="0" aria-label="${esc(name)}">${esc(stripAnsi(text))}</pre>
   <div class="reader-footer"><span data-range></span>${button("previous", "Previous lines", issueIcon(ArrowUp))}${button("next", "Next lines", issueIcon(ArrowDown))}<button type="button" data-output="latest">Latest ↓</button></div>
 </div>`;
}
