import {
  ArrowDown,
  ArrowUp,
  Download,
  Search,
  LocateFixed,
  TriangleAlert,
  Terminal,
  Link2,
  WrapText,
  X,
} from "lucide-react";
import type { StatusCheck } from "../contract";
import { issueIcon } from "./issue-icons";
import { esc } from "./format";
import { ansiToHtml, stripAnsi } from "./ansi";

export const FAILURE = /^[ \t]*(?:[×✗✘]|(?:\(fail\)|FAIL\b|FAILED\b|error:))/im;

export function outputLines(text: string) {
  let count = text && !text.endsWith("\n") ? 1 : 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) count++;
  return count;
}

type Streams = { stdout: string; stderr: string };

export function preferredStream({ stdout, stderr }: Streams, failed: boolean) {
  if (!stdout && stderr) return "stderr";
  if (failed && stderr && FAILURE.test(stripAnsi(stderr)) && !FAILURE.test(stripAnsi(stdout)))
    return "stderr";
  return "stdout";
}

export function streamToolbar(
  streams: Streams,
  selected: "stdout" | "stderr",
  data: string,
  wrap: boolean,
  download: boolean,
  link = true,
) {
  const tabs = (["stdout", "stderr"] as const)
    .map((stream) => {
      const count = outputLines(streams[stream]);
      const lines = count.toLocaleString("en-US");
      const label = stream + " · " + lines + (count === 1 ? " line" : " lines");
      return `<button type="button" data-action="check-stream" ${data} data-stream="${stream}" aria-pressed="${selected === stream}" aria-label="${label}" title="${label}">${issueIcon(stream === "stdout" ? Terminal : TriangleAlert)}${stream}<small>${lines}</small></button>`;
    })
    .join("");
  const tool = (action: string, label: string, icon: string, pressed = "") =>
    `<button type="button" data-action="${action}" ${data} title="${label}" aria-label="${label}"${pressed}>${icon}</button>`;
  return `<div class="terminal-toolbar"><div role="group" aria-label="Output stream">${tabs}</div>
    <div role="group" aria-label="Log actions">
    ${tool("wrap-output", "Wrap lines", issueIcon(WrapText), ` aria-pressed="${wrap}"`)}
    ${link ? tool("copy-check-link", "Copy link", issueIcon(Link2)) : ""}
    ${download ? tool("download-output", "Download output", issueIcon(Download)) : ""}
    </div></div>`;
}

export function runningTestProgress(check: StatusCheck) {
  if (check.state !== "running" || check.waiting) return "";
  const reported = check.liveTail && testProgress(check.liveTail);
  if (reported) return reported;
  return check.id === "test" || check.testSelection
    ? '<div class="tests-running" role="progressbar" aria-label="Running tests"></div>'
    : "";
}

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

export function outputCommand(command: string) {
  return command ? `<code class="output-command">$ ${esc(command)}</code>` : "";
}

export function checkOutput(
  key: string,
  text: string,
  name: string,
  live: boolean,
  {
    wrap = true,
    failed = false,
    command = "",
  }: { wrap?: boolean; failed?: boolean; command?: string } = {},
) {
  const button = (action: string, label: string, icon: string) =>
    `<button type="button" data-output="${action}" title="${label}" aria-label="${label}">${icon}</button>`;
  const compact = failed && outputLines(text) <= 10;
  const controls = live
    ? `<button type="button" data-output="pause">Pause</button>${button("save", "Download available output", issueIcon(Download))}`
    : "";
  return `<div class="check-reader" data-reader="${esc(key)}" data-live="${live}" data-wrap="${wrap}" data-failed="${failed}">
   <div class="reader-controls"><span data-follow-status></span><button type="button" data-output="failure" aria-label="Jump to failure" title="Jump to failure" hidden>${issueIcon(LocateFixed)}Failure</button><div class="reader-search">${issueIcon(Search)}<input id="find-${encodeURIComponent(key)}" type="search" autocomplete="off" placeholder="Find in log" aria-label="Search ${esc(name)}"/><button type="button" data-output="clear" aria-label="Clear search" hidden>${issueIcon(X)}</button></div>${controls}</div>
   ${outputCommand(command)}<pre${compact ? " data-compact" : ""} tabindex="0" data-log="${esc(key)}" aria-label="${esc(name)}">${compact ? ansiToHtml(text) : esc(stripAnsi(text))}</pre>
   <div class="reader-footer"><span data-range role="status"></span>${button("previous", "Previous lines", issueIcon(ArrowUp))}${button("next", "Next lines", issueIcon(ArrowDown))}<button type="button" data-output="latest">Latest ↓</button></div>
 </div>`;
}
