import type { WorkspacePage } from "./settings-pages";

export function workspaceSettingsBody(
  page: Exclude<WorkspacePage, "overview">,
  mounts: string,
): string {
  return `<div data-design-primitive><div class="ws-layout" data-ws-page="${page}">
    <div class="settings-body">${mounts}<div id="workspace-save"></div></div>
    <aside aria-label="Workspace details">
      <div data-ws-summary></div><div data-ws-related></div><div data-ws-audit></div>
    </aside>
  </div></div>`;
}
