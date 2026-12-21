import { journalCaught } from "../journal";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { controls, plain, utcDate } from "./finding-groups";
import { settingsChoice } from "./ui/design-markup";

import type { FindingGroupsResponse } from "../finding-groups";

export type FindingSettings = { grouping: boolean; groupingTime: string };

const PATH = "/api/settings/findings";

/** When grouping runs, with the schedule behind Change for people who may set it. */
export function renderGrouping(
  groups: FindingGroupsResponse | null | undefined,
  local: boolean,
  busy: boolean,
  time?: string,
): string {
  if (!groups) return "";
  const when = !groups.enabled ? "off" : time === undefined ? "daily" : `daily at ${esc(time)} UTC`;
  if (!groups.canChange || !local)
    return plain(
      `<span class="findings-tally">Grouping ${when}${groups.canChange ? "" : " · set by workspace admins"}</span>`,
    );
  const run = groups.lastRun ? `Last run ${utcDate(groups.lastRun.startedAt)} UTC` : "Not run yet";
  const disabled = busy ? " disabled" : "";
  return plain(`<span class="findings-tally">Grouping ${when} ·</span>
    <button class="findings-change" type="button" popovertarget="findings-grouping">Change</button>
    <div class="findings-picker findings-grouping" id="findings-grouping" popover role="dialog" aria-label="Grouping schedule">
      ${controls(
        settingsChoice({
          kind: "toggle",
          name: "finding-grouping",
          label: "Group similar findings into suggested fixes once a day",
          hint: run,
          defaultChecked: groups.enabled,
          disabled: busy,
        }),
      )}
      ${
        time === undefined
          ? "<p>Grouping time is unavailable.</p>"
          : `<form data-grouping-time=""><label for="grouping-time">Time (UTC)</label>${controls(`<input id="grouping-time" name="groupingTime" type="time" required value="${esc(time)}"${disabled}><button class="btn" type="submit"${disabled}>Save time</button>`)}</form>`
      }
    </div>`);
}

export async function findingSettingsRequest(
  engine: string,
  body?: { grouping: boolean } | { groupingTime: string },
): Promise<FindingSettings> {
  const response = await fetch(new URL(PATH, engine), {
    method: body ? ("groupingTime" in body ? "PUT" : "POST") : "GET",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(body
        ? { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch((error) => {
    journalCaught(error, "finding-settings.findingSettingsRequest.json", null);
    return {};
  });
  if (!response.ok)
    throw new Error(
      typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
      { cause: response.status },
    );
  return data as FindingSettings;
}
