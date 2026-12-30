import { FileText, Lock } from "lucide-react";
import { useEffect, useState, useRef, type ReactNode } from "react";
import { SETUP_PROVIDERS } from "../../../plugins/shipped";
import { trackerSetupRegistration } from "../../../dashboard-links";
import type { Entry } from "./plugin-settings";
import { Field, shownFields, type Values } from "./plugin-fields";
import { isWebPage, PluginActionBar, stateLabels } from "./plugin-actions";
import { pluginSettingsRequest, pressPluginButton } from "./plugin-requests";
import { typedSecrets } from "./plugin-secrets";
import { RestartPaws } from "./restart-paws";
import { SetupLinks } from "./registration-links";
import { readAppSetup, saveAppSetup } from "./github-app-setup";
import { appRegistration } from "./github-url";
import { runningCodeHost } from "./running-code-host";
import { readCsrfToken } from "./csrf";

const { host, tracker } = SETUP_PROVIDERS;
export type SetupAction = "save" | "authorize" | "ready" | "blocked";
type Props = {
  plugin: Entry;
  engine: string;
  load: () => Promise<void>;
  onSetupAction?: (action: SetupAction) => void;
};
type AppData = Awaited<ReturnType<typeof readAppSetup>>;
const failed = (reason: unknown) =>
  reason instanceof Error ? reason.message : "Unable to save. Check the settings and try again.";
export function guidedPlugin(plugin: Entry) {
  return (
    plugin.id === host.id ||
    plugin.id === tracker.id ||
    ((plugin.id.startsWith("network:") || plugin.id.startsWith("vm-provider:")) &&
      !plugin.ownSettings &&
      !plugin.presets?.length &&
      plugin.bindings.every((slot) => !slot.input || slot.input === "line"))
  );
}

function useSetupAction(callback: Props["onSetupAction"], action: SetupAction) {
  useEffect(() => {
    callback?.(action);
    return () => callback?.("blocked");
  }, [callback, action]);
}
function Feedback({ error, children }: { error?: boolean; children: ReactNode }) {
  const result = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    result.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <p role={error ? "alert" : "status"} ref={result}>
      {children}
    </p>
  );
}
function Intro({ title }: { title: string }) {
  return (
    <>
      <p className="setup-plugin-subtitle">{title}</p>
      <div className="setup-plugin-private">
        <Lock size={14} />
        Saved credentials stay on the Paws host. Leave saved fields blank to keep them.
      </div>
    </>
  );
}
function AppEditor({ onSetupAction }: Pick<Props, "onSetupAction">) {
  const local = runningCodeHost()?.localOwner ?? false;
  const [data, set] = useState<AppData>();
  const [error, fail] = useState("");
  const [org, select] = useState(false);
  const [owner, change] = useState("");
  const [filename, choose] = useState("");
  const [busy, wait] = useState(false);
  const [editing, edit] = useState(false);
  useEffect(() => {
    let active = true;
    void readAppSetup().then(
      (result) => {
        if (active) set(result);
      },
      (reason) => {
        if (active) fail(failed(reason));
      },
    );
    return () => {
      active = false;
    };
  }, []);
  const configured = !!data?.configured && !data.needsWebhookSecret && !data.needsPrivateKey;
  const editable = !!data?.canManage && (!configured || editing);
  useSetupAction(
    onSetupAction,
    busy ? "blocked" : editable ? "save" : configured ? "ready" : "blocked",
  );
  if (!data)
    return error ? <p role="alert">{error}</p> : <p role="status">Checking app settings…</p>;
  const hasKey = data.configured && !data.needsPrivateKey;
  const hasHook = data.configured && !data.needsWebhookSecret;
  const registration =
    org && !owner.trim()
      ? null
      : appRegistration(window.location.origin, data, local, org ? owner.trim() : "");
  const hook = registration && new URL(registration.url).searchParams.get("webhook_url");
  const submit = async (form: HTMLFormElement) => {
    if (busy || !editable) return;
    fail("");
    wait(true);
    try {
      await saveAppSetup(form, readCsrfToken(document), hasKey, local);
    } catch (reason) {
      fail(failed(reason));
    } finally {
      wait(false);
    }
  };
  return (
    <div className="setup-plugin">
      <Intro
        title={
          local
            ? "Set up access to selected repositories."
            : "Set up team sign-in and access to selected repositories."
        }
      />
      {!editable ? (
        <div className="guide-row">
          <strong>
            {configured ? "App configured" : "Ask a workspace admin to configure the app."}
          </strong>
          {data.canManage && (
            <button type="button" onClick={() => edit(true)}>
              Edit credentials
            </button>
          )}
        </div>
      ) : (
        <form
          id="setup-plugin-form"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(event.currentTarget);
          }}
        >
          {!data.configured && (
            <>
              <label>
                App owner
                <select
                  name="appOwner"
                  value={org ? "org" : "self"}
                  onChange={(event) => select(event.target.value === "org")}
                >
                  <option value="self">Personal account</option>
                  <option value="org">Organization</option>
                </select>
              </label>
              {org && (
                <label>
                  Organization login
                  <input
                    required
                    autoComplete="off"
                    value={owner}
                    maxLength={39}
                    onChange={(event) => change(event.target.value)}
                  />
                </label>
              )}
              {registration ? (
                <SetupLinks
                  label={"Register " + host.label + " App"}
                  registration={registration}
                  manage={registration.manage}
                  hint={
                    host.label +
                    " opens with your callbacks" +
                    (hook ? " and webhook URL." : " and webhooks off.")
                  }
                />
              ) : (
                <p role="alert">Enter the organization login.</p>
              )}
            </>
          )}
          <div className="setup-plugin-grid">
            <label>
              App ID
              <input
                name="appId"
                inputMode="numeric"
                pattern="[1-9][0-9]{0,19}"
                placeholder="123456"
                defaultValue={data.appId ?? ""}
                required
              />
            </label>
            <label>
              Client ID
              <input
                name="clientId"
                placeholder="Iv1.…"
                defaultValue={data.clientId ?? ""}
                readOnly={data.configured}
                required
              />
            </label>
            <label>
              Client secret
              <input
                name="clientSecret"
                type="password"
                autoComplete="new-password"
                placeholder={data.configured ? "Saved" : "Client secret"}
                required={!data.configured}
              />
            </label>
            {!hasHook && (
              <label>
                Webhook secret
                <input
                  name="webhookSecret"
                  type="password"
                  autoComplete="new-password"
                  placeholder="Signing secret"
                  required
                />
              </label>
            )}
          </div>
          {!hasHook && <p>Paws requires a matching webhook secret even when delivery is off.</p>}
          <label>
            {hasKey ? "Replace private key (PEM)" : "Private key (PEM)"}
            <span className="setup-key-file">
              <FileText size={16} />
              <span>{filename || (hasKey ? "Saved" : "No file selected")}</span>
              <b>Upload .pem</b>
              <input
                type="file"
                name="privateKeyPem"
                aria-label="Private key (PEM)"
                accept=".pem"
                required={!hasKey}
                onChange={(event) => choose(event.target.files?.[0]?.name ?? "")}
              />
            </span>
          </label>
          <p>Choose a PEM file up to 8 KB.{!local && " Sign in to verify changes."}</p>
          {busy && <p role="status">Checking app settings…</p>}
          {error && <Feedback error>{error}</Feedback>}
        </form>
      )}
      {registration && (
        <details>
          <summary>Permissions, URLs and events</summary>
          <p>{registration.instructions}</p>
        </details>
      )}
    </div>
  );
}

function SchemaEditor({ plugin, engine, onSetupAction, load }: Props) {
  const [changes, set] = useState<Values>();
  const [secrets, type] = useState<Record<string, string>>({});
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [notice, note] = useState("");
  const [stale, requireReload] = useState(false);
  const [completed, finish] = useState(false);
  const draft = changes ?? plugin.workspace;
  const fields = shownFields(plugin);
  const slots = [...plugin.bindings, ...(plugin.secrets ?? [])];
  const connected = plugin.status?.connected;
  const trackerPage = plugin.id === tracker.id;
  const network = plugin.id.startsWith("network:");
  const snapshots = fields.some((field) => field.key === "prepareSnapshot");
  const keys = typedSecrets(plugin.bindings, secrets);
  const inline = Object.fromEntries(
    (plugin.secrets ?? []).flatMap(({ id }) =>
      secrets[id]?.trim() ? [[id, secrets[id]!.trim()]] : [],
    ),
  );
  const dirty = !!changes || Object.keys(keys).length > 0 || Object.keys(inline).length > 0;
  const editable = plugin.canEdit && !plugin.ownSettings;
  const connect =
    trackerPage && !connected && plugin.actions?.find((a) => a.kind === "connect" && !a.confirm);
  const save =
    editable && !stale && (dirty || !!connect || (!completed && connected !== true)) && !busy;
  useSetupAction(
    onSetupAction,
    save
      ? connect
        ? "authorize"
        : "save"
      : connected && !busy && !stale && !dirty
        ? "ready"
        : "blocked",
  );
  const webhook = plugin.copy?.find((entry) => entry.id === "webhook-url")?.value ?? null;
  const callback = plugin.copy?.find((entry) => entry.id === "callback-url")?.value;
  const link = plugin.links?.[0]?.url;
  const registration =
    trackerPage && link && callback
      ? trackerSetupRegistration(link, callback, webhook, draft)
      : null;
  const postedWebhook = registration?.includesWebhook;
  const values =
    postedWebhook && draft.webhooks === undefined ? { ...draft, webhooks: true } : draft;
  const receive = values.webhooks ?? plugin.defaults.webhooks;
  const modify = (key: string, value: unknown) => {
    const next = { ...values };
    if (value === undefined || value === "") delete next[key];
    else next[key] = value;
    set(next);
    note("");
  };
  const secret = (key: string) => {
    const slot = slots.find((s) => s.id === key);
    if (!slot) return null;
    const saved = plugin.bindings.some((b) => b.id === key && !!b.version);
    const required =
      !saved &&
      ((trackerPage && (key === "clientSecret" || (key === "webhookSecret" && !!receive))) ||
        (snapshots && key === "token"));
    return (
      <label key={key}>
        {slot.label}
        <input
          type="password"
          name={key}
          aria-label={slot.label}
          value={secrets[key] ?? ""}
          required={required}
          maxLength={8192}
          autoComplete="new-password"
          placeholder={
            saved
              ? "Saved"
              : key === "token"
                ? plugin.label.toLowerCase() + "_…"
                : key === "webhookSecret"
                  ? "Signing secret"
                  : "Client secret"
          }
          onChange={(event) => {
            type({ ...secrets, [key]: event.target.value });
            note("");
          }}
        />
        {!trackerPage && (
          <small>
            {snapshots
              ? "Use a workspace key with sandbox lifecycle, exec and network access."
              : slot.help}
          </small>
        )}
      </label>
    );
  };
  const field = (key: string) => {
    const found = fields.find((item) => item.key === key);
    if (!found) return null;
    const { schema, label, help } = found;
    const value = values[key] ?? plugin.defaults[key];
    const optional = ["team", "appUserId", "snapshot"].includes(key);
    if (schema.type === "boolean")
      return (
        <label key={key} className="setup-plugin-toggle">
          <input
            type="checkbox"
            name={key}
            checked={value === true}
            onChange={(event) => modify(key, event.target.checked)}
          />
          <span>
            {key === "prepareSnapshot" ? "Prepare a snapshot for each Paws version" : label}
            <small>
              {key === "webhooks"
                ? "Off uses polling. A signed delivery must pass before activation."
                : key === "prepareSnapshot"
                  ? "Installation setting. Preparation can create billable VMs in a live workspace."
                  : help}
            </small>
          </span>
        </label>
      );
    const placeholder =
      key === "team"
        ? "All teams or key, e.g. ENG"
        : key === "appUserId"
          ? "Match an app user"
          : key === "snapshot"
            ? "Snapshot name or bsh_…"
            : key === "clientId"
              ? "Client ID"
              : "";
    return (
      <label key={key}>
        {label}
        {optional ? " · optional" : ""}
        {schema.type === "string" && !schema.enum && !schema.oneOf ? (
          <input
            name={key}
            type="text"
            value={String(value ?? "")}
            required={key === "clientId"}
            maxLength={schema.maxLength}
            placeholder={placeholder}
            onChange={(event) => modify(key, event.target.value)}
          />
        ) : (
          <Field label={label} value={value} schema={schema} set={(next) => modify(key, next)} />
        )}
        {help && !trackerPage && <small>{help}</small>}
      </label>
    );
  };
  const submit = async () => {
    if (!save) return;
    wait(true);
    fail("");
    note("");
    let wrote = false;
    try {
      if (changes || Object.keys(inline).length) {
        await pluginSettingsRequest(engine, "PUT", {
          id: plugin.id,
          expectedRevision: plugin.revision,
          values,
          ...(Object.keys(inline).length ? { secrets: inline } : {}),
        });
        wrote = true;
      }
      for (const slot of plugin.bindings) {
        if (!keys[slot.id]) continue;
        await pluginSettingsRequest(engine, "POST", {
          id: plugin.id,
          slot: slot.id,
          version: slot.version,
          secret: keys[slot.id],
        });
        wrote = true;
      }
      type({});
      set(undefined);
      await load();
      if (connect) {
        const { result } = await pressPluginButton(engine, {
          pluginId: plugin.id,
          action: connect.id,
        });
        if (result.kind !== "open" || !isWebPage(result.url))
          throw new Error("Cannot open workspace authorization. Check the plugin settings.");
        window.location.assign(result.url);
        return;
      }
      const check = plugin.actions?.find((action) => action.kind === "check" && !action.confirm);
      const health = plugin.canCheck
        ? await pluginSettingsRequest(engine, "POST", { id: plugin.id })
        : check
          ? (await pressPluginButton(engine, { pluginId: plugin.id, action: check.id })).result
          : null;
      const result = health?.state as keyof typeof stateLabels | undefined;
      const next = result
        ? stateLabels[result]
        : trackerPage && !connected
          ? "Connect your workspace to finish."
          : "";
      note((wrote ? "Settings saved. " + next : next || "No changes.").trim());
      finish(!result || result === "working");
    } catch (reason) {
      requireReload(wrote);
      fail((wrote ? "Some changes were saved. Reload before retrying. " : "") + failed(reason));
    } finally {
      wait(false);
    }
  };
  return (
    <div className="setup-plugin">
      <Intro
        title={
          trackerPage
            ? "Authorize the workspace first, then link your own identity."
            : network
              ? "Private networking for runner VMs"
              : snapshots
                ? "Workspace token and VM snapshots"
                : "Runner credentials and settings"
        }
      />
      {plugin.problem && <p role="alert">{plugin.problem}</p>}
      <form
        id="setup-plugin-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <fieldset disabled={!editable || busy}>
          {trackerPage ? (
            <>
              {registration && (
                <SetupLinks
                  registration={registration}
                  label={"Create " + tracker.label + " OAuth app"}
                  manage={new URL("./", registration.url).href}
                  hint={
                    postedWebhook
                      ? "Callback, webhook and 4 events prefilled. Paws requests scopes when you connect."
                      : "Callback prefilled. Webhooks are off. Paws requests scopes when you connect."
                  }
                />
              )}
              <div className="setup-plugin-grid">
                {field("clientId")}
                {secret("clientSecret")}
                {field("team")}
                {field("appUserId")}
              </div>
              {field("webhooks")}
              {receive === true && !postedWebhook && (
                <p role="alert">Set up a public receiver in Webhooks or switch to polling.</p>
              )}
              {secret("webhookSecret")}
              {registration && (
                <details>
                  <summary>Scopes and events</summary>
                  <p>{registration.instructions}</p>
                </details>
              )}
              <details>
                <summary>Session settings</summary>
                {fields
                  .filter((f) => !["clientId", "team", "appUserId", "webhooks"].includes(f.key))
                  .map((f) => field(f.key))}
              </details>
              {slots
                .filter((slot) => !["clientSecret", "webhookSecret"].includes(slot.id))
                .map((slot) => secret(slot.id))}
            </>
          ) : (
            <>
              {slots.map((slot) => secret(slot.id))}
              {fields.map((f) => field(f.key))}
              {plugin.links && (
                <div className="setup-registration">
                  {plugin.links.map((item) => (
                    <a key={item.url} href={item.url} rel="noopener noreferrer" target="_blank">
                      {item.label}
                    </a>
                  ))}
                </div>
              )}
              {snapshots && (
                <>
                  <details>
                    <summary>Required permissions</summary>
                    <p>
                      Use a workspace key that can create, run, inspect and delete sandboxes and
                      manage network access.
                    </p>
                  </details>
                  <div className="guide-notice">
                    <Lock size={14} /> Keep inbound access blocked on runner VMs.
                  </div>
                </>
              )}
            </>
          )}
        </fieldset>
      </form>
      {busy && <p role="status">Checking settings…</p>}
      {error && (
        <Feedback error>
          {error}{" "}
          <button
            type="button"
            onClick={() => {
              type({});
              set(undefined);
              fail("");
              void load()
                .then(() => requireReload(false))
                .catch((reason) => fail(failed(reason)));
            }}
          >
            Reload
          </button>
        </Feedback>
      )}
      {notice && <Feedback>{notice}</Feedback>}
      {trackerPage && connected && <p>Workspace connected.</p>}
      {trackerPage && !connected && !connect && (
        <PluginActionBar
          engine={engine}
          pluginId={plugin.id}
          actions={(plugin.actions ?? []).filter((action) => action.kind === "connect")}
          disabled={!editable || dirty || busy || stale || !plugin.workspace.clientId}
          done={load}
        />
      )}
      {plugin.restartRequired && (
        <RestartPaws
          engine={engine}
          hint="Restart Paws after saving to apply changes."
          disabled={busy || dirty}
        />
      )}
    </div>
  );
}

export function SetupEditor(props: Props) {
  const { plugin } = props;
  if (plugin.state && plugin.state !== "running")
    return (
      <div className="setup-plugin">
        <p role="status">{plugin.reason || "This plugin is not running."}</p>
        {plugin.state === "waiting_for_restart" && (
          <RestartPaws needed engine={props.engine} hint="Restart Paws to activate the plugin." />
        )}
      </div>
    );
  if (plugin.id === host.id) return <AppEditor onSetupAction={props.onSetupAction} />;
  return <SchemaEditor {...props} />;
}
