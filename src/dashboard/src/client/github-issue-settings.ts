import { esc } from "./format";
import { settingsCheckbox } from "./settings-forms";
import { settingsRow } from "./ui/design-markup";
import { renderMarkup } from "./theme";
import { journalCaught } from "../journal";

const WHO = {
  members: "Choose repositories where collaborators with write access can request work.",
  owner:
    "Choose repositories where your own GitHub account can request work. Link it in Settings › Your account first.",
} as const;

export async function mountGitHubIssues(root: HTMLElement, csrfToken: string, localOwner = false) {
  const parent = root.querySelector("#workspace-github-integration");
  if (!parent) return;
  const path = "/api/settings/plugins";
  try {
    const response = await fetch(path, { cache: "no-store" });
    if (!response.ok) return;
    const data = (await response.json()) as {
      admin: boolean;
      repositories?: string[];
      githubIssues?: string[];
    };
    const enabled = data.githubIssues;
    if (!data.admin || !enabled || !data.repositories?.length) return;
    const group = document.createElement("div");
    renderMarkup(
      group,
      settingsRow(
        {
          label: "GitHub Issues",
          hint: `${localOwner ? WHO.owner : WHO.members} A label on the issue starts the work, paws:start by default. Set the labels in Plugins. Restart Paws there after enabling a repository or changing labels. Turning intake off takes effect immediately. Linear blocker labels and planning sessions do not apply.`,
        },
        '<div class="settings-stack">' +
          data.repositories
            .map((repository) =>
              settingsCheckbox(
                'data-issue-repository="' + esc(repository) + '"',
                repository,
                enabled.includes(repository),
              ),
            )
            .join("") +
          '<p class="ds-hint" role="status"></p></div>',
      ),
    );
    parent.append(group);
    const notice = group.querySelector<HTMLElement>('[role="status"]')!;
    for (const input of group.querySelectorAll<HTMLInputElement>("[data-issue-repository]")) {
      input.addEventListener("change", () => void save());
      async function save() {
        input.disabled = true;
        try {
          const result = await fetch(path, {
            method: "POST",
            headers: { "content-type": "application/json", "x-paws-csrf": csrfToken },
            body: JSON.stringify({
              repository: input.dataset.issueRepository,
              githubIssues: input.checked,
            }),
          });
          if (!result.ok) throw new Error("GitHub Issues switch was refused");
          notice.textContent = input.checked
            ? "Saved. Restart Paws under Workspace › Plugins to start taking requests."
            : "Intake turned off.";
        } catch (error) {
          journalCaught(error, "githubIssues.toggle", null);
          input.checked = !input.checked;
          notice.textContent =
            "Could not save. Check Issues permissions and events in the GitHub App, then refresh.";
        } finally {
          input.disabled = false;
        }
      }
    }
  } catch (error) {
    journalCaught(error, "githubIssues.settings", null);
  }
}
