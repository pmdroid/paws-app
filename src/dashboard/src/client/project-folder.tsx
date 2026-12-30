import { useRef, useState } from "react";
import type { InstalledAgent } from "../agents";
import { PluginChoices } from "./onboarding-plugins";
import { routeHref, pluginHref } from "./route";
import { type FolderList, renderFolderPicker } from "./folder-picker";
import {
  addLocalFolder,
  listFolders,
  inspectLocalFolder,
  inspectHostedProject,
  type ProjectPreview,
  type Proposal,
} from "./local-folders";
import { themedMarkup } from "./theme";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export function LocalProject({ cancel, agents }: { cancel: () => void; agents: InstalledAgent[] }) {
  const [path, choose] = useState("");
  const [branch, setBranch] = useState("");
  const [listing, show] = useState<FolderList>();
  const [preview, set] = useState<ProjectPreview>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const pending = useRef(false);
  const run = async (action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    wait(true);
    fail("");
    try {
      await action();
    } finally {
      pending.current = false;
      wait(false);
    }
  };
  const browse = (where: string | null) =>
    run(async () => {
      const result = await listFolders(where);
      if (result.ok) show(result.list);
      else fail(result.error);
    });
  const propose = (proposal: Proposal, approval?: string) => {
    if (!preview) return;
    void run(async () => {
      set({ ...preview, patch: undefined });
      const result = await inspectLocalFolder(path, preview.branch, proposal, approval);
      if (result.ok) set(result.preview);
      else fail(result.error);
    });
  };
  function inspect(folder: string) {
    show(undefined);
    choose(folder);
    set(undefined);
    void run(async () => {
      const answer = await inspectLocalFolder(folder, branch);
      if (answer.ok) set(answer.preview);
      else fail(answer.error);
    });
  }
  const submit = () => {
    if (!preview) {
      inspect(path);
      return;
    }
    void run(async () => {
      const saved = await addLocalFolder(path, preview.branch, preview.head);
      if (!saved.ok) {
        fail(saved.error);
        set(undefined);
        return;
      }
      document.dispatchEvent(new Event("paws:repositories-changed"));
    });
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <fieldset disabled={busy}>
        <label htmlFor="project-folder">Folder on this computer</label>
        <div className="flex gap-2">
          <Input
            id="project-folder"
            value={path}
            placeholder="Choose a Git folder"
            required
            autoComplete="off"
            spellCheck={false}
            maxLength={2048}
            onChange={(e) => {
              choose(e.currentTarget.value);
              set(undefined);
            }}
          />
          <Button variant="outline" type="button" onClick={() => void browse(null)}>
            Browse
          </Button>
        </div>
        {listing && (
          <div
            onClick={(event) => {
              if (!(event.target instanceof Element)) return;
              const target = event.target.closest<HTMLElement>("[data-folder-action]");
              if (!target) return;
              const { folderAction, folderAt } = target.dataset;
              if (folderAction === "close") show(undefined);
              if (folderAction === "open" && folderAt) void browse(folderAt);
              if (folderAction === "pick" && folderAt) inspect(folderAt);
            }}
          >
            {themedMarkup(renderFolderPicker(listing))}
          </div>
        )}
        <p>Choose a local folder that contains a Git repository.</p>
        <details>
          <summary>Branch</summary>
          <Input
            aria-label="Branch"
            value={branch}
            placeholder="Checked-out branch"
            maxLength={255}
            onChange={(e) => {
              setBranch(e.currentTarget.value);
              set(undefined);
            }}
          />
        </details>
        {preview && (
          <>
            <PolicySummary preview={preview} agents={agents} propose={propose} hosted={false} />
            {(preview.config !== "valid" || preview.checks !== "valid") && (
              <p role="status">
                Commit the missing or corrected policy before starting work.{" "}
                <Button type="button" variant="outline" onClick={() => inspect(path)}>
                  Recheck
                </Button>
              </p>
            )}
            <p>Adding a project does not start work or change your checkout.</p>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="project-actions">
          <Button variant="ghost" type="button" onClick={cancel}>
            Cancel
          </Button>
          <Button className="project-primary" type="submit" disabled={busy || !path}>
            {busy ? "Working…" : preview ? "Add project" : "Inspect project"}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

type EditorProps = {
  preview: ProjectPreview;
  agents: InstalledAgent[];
  hosted: boolean;
  propose: (proposal: Proposal, approval?: string) => void;
};
function PolicySummary({ preview, agents, propose, hosted }: EditorProps) {
  return (
    <>
      <div className="project-row">
        <strong>{preview.branch}</strong>
        <code>{preview.head.slice(0, 10)}</code>
      </div>
      <div className="project-row">
        <code>.agents/paws.yaml</code>
        <span>{preview.config}</span>
      </div>
      <div className="project-row">
        <code>.agents/closeout.yaml</code>
        <span>{preview.checks}</span>
      </div>
      {preview.roles.map(({ role, agent, model, provider }) => (
        <p key={role}>
          {role === "implementer" ? "Implementer" : "Reviewer"} ·{" "}
          {[agent, provider, model ?? "Default model"].filter(Boolean).join(" · ")}
        </p>
      ))}
      {preview.checkIds.length > 0 && <p>Checks · {preview.checkIds.join(", ")}</p>}
      {preview.agents
        .filter((agent) => !agents.some((installed) => installed.id === agent))
        .map((agent) => (
          <details key={agent}>
            <summary>Missing agent · {agent}</summary>
            <PluginChoices
              kind="agent-provider"
              only={"agent-provider:" + agent}
              configure={(id) => window.location.assign(pluginHref(id))}
            />
          </details>
        ))}
      {preview.roles.map(({ role, agent, model }) => {
        const installed = agents.find((entry) => entry.id === agent);
        if (!installed) return null;
        if (role === "reviewer" && !installed.supports.review)
          return (
            <p key={role} role="alert">
              {installed.label} does not support review.
            </p>
          );
        if (
          model &&
          installed.models?.length &&
          !installed.models.some((item) => item.id === model)
        )
          return (
            <p key={role} role="alert">
              {installed.label} does not list model {model}.
            </p>
          );
        return null;
      })}
      {(preview.config === "missing" || preview.checks === "missing") && (
        <PolicyEditor
          key={preview.head}
          preview={preview}
          agents={agents}
          propose={propose}
          hosted={hosted}
        />
      )}
    </>
  );
}
export function HostedPolicy({
  repository,
  agents,
}: {
  repository: string;
  agents: InstalledAgent[];
}) {
  const [preview, show] = useState<ProjectPreview>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const pending = useRef(false);
  async function inspect(proposal?: Proposal, approval?: string) {
    if (pending.current) return;
    pending.current = true;
    wait(true);
    fail("");
    try {
      const result = await inspectHostedProject(repository, proposal, approval);
      if (result.ok) show(result.preview);
      else {
        show(undefined);
        fail(result.error);
      }
    } finally {
      wait(false);
      pending.current = false;
    }
  }
  return (
    <div className="grid gap-2">
      <Button variant="outline" type="button" disabled={busy} onClick={() => void inspect()}>
        {busy ? "Checking…" : preview ? "Recheck policy" : "Inspect project policy"}
      </Button>
      {error && <p role="alert">{error}</p>}
      {preview && (
        <PolicySummary
          hosted={true}
          agents={agents}
          preview={preview}
          propose={(proposal, approval) => void inspect(proposal, approval)}
        />
      )}
    </div>
  );
}

function PolicyEditor({ preview, agents, propose, hosted }: EditorProps) {
  const [writer, write] = useState(0);
  const [reviewer, review] = useState(0);
  const [command, enter] = useState("");
  const [edited, change] = useState(false);
  const models = agents.flatMap((agent) => {
    const choices = agent.models?.length ? agent.models : [{ id: null, label: "Default model" }];
    return choices.map((model) => ({
      profile: { agent: agent.id, model: model.id },
      label: agent.label + " · " + model.label,
      review: agent.supports.review,
    }));
  });
  const primary = models[writer];
  const reviewers = models.filter(
    ({ review: canReview, profile }) =>
      canReview &&
      (profile.model !== primary?.profile.model ||
        (profile.model === null && profile.agent !== primary?.profile.agent)),
  );
  const secondary = reviewers[reviewer];
  const config = preview.config === "missing";
  const checks = preview.checks === "missing";
  const ready = (!config || (primary && secondary)) && (!checks || command.trim());
  const submit = (approval?: string) => {
    change(false);
    propose(
      {
        head: preview.head,
        ...(config ? { implementer: primary?.profile, reviewer: secondary?.profile } : {}),
        ...(checks ? { command: command.trim().split(/\s+/) } : {}),
      },
      approval,
    );
  };
  return (
    <details className="project-proposal" onChange={() => change(true)}>
      <summary>Prepare missing files</summary>
      {config && (
        <>
          <label>
            Implementation model
            <select
              value={writer}
              onChange={(e) => {
                write(Number(e.currentTarget.value));
                review(0);
              }}
            >
              {models.map(({ label }, index) => (
                <option key={index} value={index}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Review model
            <select value={reviewer} onChange={(e) => review(Number(e.currentTarget.value))}>
              {reviewers.map(({ label }, index) => (
                <option key={index} value={index}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {!secondary && (
            <p>
              Choose distinct models with a reviewer.{" "}
              <a href={routeHref({ view: "workspace", page: "plugins" })}>Manage plugins</a>
            </p>
          )}
        </>
      )}
      {checks && (
        <>
          <label>
            Test command
            <Input
              value={command}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (ready) submit();
                }
              }}
              placeholder="bun test"
              maxLength={512}
              onChange={(e) => enter(e.currentTarget.value)}
            />
          </label>
          <p>
            Enter the executable and space-separated arguments. No shell syntax. Preview never runs
            the command.
          </p>
        </>
      )}
      <Button variant="outline" type="button" disabled={!ready} onClick={() => submit()}>
        Review patch
      </Button>
      {!edited && preview.patch && (
        <>
          <pre>{preview.patch}</pre>
          <p>
            Review the files before creating a separate branch from {preview.head.slice(0, 10)}.
            Merge into {preview.branch} when ready, then recheck.
          </p>
          <a
            download={"paws-" + preview.head.slice(0, 10) + ".patch"}
            href={"data:text/plain;charset=utf-8," + encodeURIComponent(preview.patch)}
          >
            Download patch
          </a>
          {preview.proposalUrl ? (
            <a href={preview.proposalUrl} rel="noreferrer" target="_blank">
              Review setup pull request
            </a>
          ) : preview.setupBranch ? (
            <p role="status">
              Created <code>{preview.setupBranch}</code>. Your checkout is unchanged.
            </p>
          ) : (
            preview.approval && (
              <Button type="button" onClick={() => submit(preview.approval)}>
                {hosted ? "Approve and open setup pull request" : "Approve and create setup branch"}
              </Button>
            )
          )}
        </>
      )}
    </details>
  );
}
