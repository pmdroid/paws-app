import { useEffect, useState, type FormEvent } from "react";
import { formatCount } from "./costs";
import { readCsrfToken } from "./csrf";
import { pluginHref } from "./plugin-requests";
import { loadPlugins } from "./plugin-search";
import { routeHref } from "./route";
import { Button } from "./ui/button";
import { SettingsChoice, SettingsRow, SettingsSection } from "./ui/design";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";

const EXPORT = "/api/settings/cost-export";
const RUNS = "/api/settings/cost-export/runs";
const RUN = "/api/settings/cost-export/run";
const CHECK = "/api/settings/cost-export/check";
const BUDGET = "/api/settings/cost-budget";
const DESTINATIONS = "/api/settings/alert-destinations";
const DAY_MS = 86_400_000;

type ExportSettings = { enabled: boolean; available?: boolean; plugin?: string };
type ExportRun = {
  id: string;
  trigger: "schedule" | "manual";
  fromDay: string;
  toDay: string;
  status: "running" | "ok" | "failed";
  rows: number;
  files: number;
  error: string | null;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const result = await response.json().catch(() => null);
  const failedRun = path === RUN && response.status === 502 && result?.id;
  if (!response.ok && !failedRun)
    throw new Error(result?.error ?? `Request failed (${response.status}).`);
  if (result === null) throw new Error("The server returned an empty or invalid response.");
  return result as T;
}

function write(method: "PUT" | "POST", body?: object): RequestInit {
  return {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-paws-csrf": readCsrfToken(document),
    },
    body: body && JSON.stringify(body),
  };
}

type Message = { text: string; error?: boolean };
const failure = (cause: unknown): Message => ({
  text: String((cause as Error).message),
  error: true,
});

function Feedback({ message }: { message: Message | null }) {
  return (
    message && (
      <p className="ds-hint break-words" role={message.error ? "alert" : "status"}>
        {message.text}
      </p>
    )
  );
}

function useResource<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T>();
  const [message, setMessage] = useState<Message | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void load(signal).then(
      (value) => {
        if (!signal.aborted) setData(value);
      },
      (cause) => {
        if (!signal.aborted) setMessage(failure(cause));
      },
    );
    return () => controller.abort();
  }, [load, attempt]);
  return {
    data,
    message,
    retry: () => {
      setMessage(null);
      setAttempt(attempt + 1);
    },
  };
}

function ResourceFeedback({ message, retry }: { message: Message | null; retry: () => void }) {
  return message ? (
    <div className="flex flex-wrap items-center gap-2">
      <Feedback message={message} />
      <Button variant="neutral" size="sm" onClick={retry}>
        Retry
      </Button>
    </div>
  ) : (
    <p className="ds-hint" role="status">
      Loading…
    </p>
  );
}

const loadExport = (signal: AbortSignal) =>
  Promise.all([
    request<ExportSettings>(EXPORT, { signal }),
    request<{ runs: ExportRun[] }>(RUNS, { signal }),
    request<{ kind: "local" | "s3" }>("/api/settings/storage", { signal }).then(async ({ kind }) =>
      kind === "local"
        ? request(CHECK, { ...write("POST"), signal }).then(() => null, failure)
        : null,
    ),
  ]);

type Budget = { monthlyUsd: number | null };
const loadBudget = (signal: AbortSignal) => request<Budget>(BUDGET, { signal });

function BudgetForm({ initial }: { initial: Budget }) {
  const [budget, setBudget] = useState(initial.monthlyUsd?.toString() ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const monthlyUsd = budget === "" ? null : Number(budget);
      const saved = await request<Budget>(BUDGET, write("PUT", { monthlyUsd }));
      setBudget(saved.monthlyUsd?.toString() ?? "");
      setMessage({ text: "Budget saved." });
    } catch (cause) {
      setMessage(failure(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      aria-label="Monthly budget"
      onSubmit={(event) => void save(event).catch((cause) => setMessage(failure(cause)))}
    >
      <SettingsRow label="Monthly budget (USD)" controlId="cost-budget">
        <div className="flex w-full items-center gap-2">
          <Input
            id="cost-budget"
            type="number"
            min="0.01"
            max="10000000"
            step="0.01"
            placeholder="No budget"
            value={budget}
            disabled={busy}
            onChange={(event) => setBudget(event.target.value)}
          />
          <Button type="submit" variant="neutral" size="sm" disabled={busy}>
            Save
          </Button>
        </div>
        <Feedback message={message} />
      </SettingsRow>
    </form>
  );
}

function MonthlyBudget() {
  const { data, message, retry } = useResource(loadBudget);
  return (
    <section aria-label="Monthly budget" className="mb-4">
      <SettingsSection>Monthly budget</SettingsSection>
      <p className="ds-hint mb-3">
        Paws warns admins at 50%, 80% and 100% of the budget each UTC month. It counts paid agent
        usage and VM costs. Usage that a subscription includes, or that Paws only estimates from
        models.dev prices, doesn't count. VM costs are added after each UTC day ends. Paws never
        stops work over it. Leave the field blank for no budget.
      </p>
      {data ? <BudgetForm initial={data} /> : <ResourceFeedback message={message} retry={retry} />}
    </section>
  );
}

const chatServices = { slack: "Slack", discord: "Discord", teams: "Microsoft Teams" };
type ChatService = keyof typeof chatServices;
type LastAlert = { status: string; error: string | null; at: number } | null;
type AlertState = { enabled: boolean; last: LastAlert };
type MailServer = {
  host: string;
  port: number;
  user: string;
  sender: string;
  recipients: string[];
};
type Destinations = {
  chat: (AlertState & { service: ChatService }) | null;
  email: (AlertState & MailServer) | null;
};
const loadDestinations = (signal: AbortSignal) => request<Destinations>(DESTINATIONS, { signal });

function useDestination<K extends keyof Destinations>(kind: K, initial: Destinations) {
  const [saved, setSaved] = useState(initial[kind]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  function act(done: string, init: RequestInit, onSaved?: (saved: Destinations[K]) => void) {
    setBusy(true);
    setMessage(null);
    void request<Destinations | { sent: true }>(DESTINATIONS, init)
      .then((result) => {
        if (!("sent" in result)) {
          setSaved(result[kind]);
          onSaved?.(result[kind]);
        }
        setMessage({ text: done });
      })
      .catch((cause) => setMessage(failure(cause)))
      .finally(() => setBusy(false));
  }
  return { saved, busy, message, act };
}

function AlertActions({
  kind,
  saved,
  changed,
  onTest,
  onRemove,
}: {
  kind: keyof Destinations;
  saved: AlertState | null;
  changed: boolean;
  onTest: () => void;
  onRemove: () => void;
}) {
  const secondary = { type: "button", variant: "neutral", size: "sm" } as const;
  return (
    <div className="flex flex-wrap gap-2 border-t border-border pt-3">
      <Button type="submit" size="sm">
        Save {kind} alerts
      </Button>
      {saved && (
        <>
          <Button {...secondary} disabled={changed} onClick={onTest}>
            Send test
          </Button>
          <Button {...secondary} onClick={onRemove}>
            Remove
          </Button>
        </>
      )}
    </div>
  );
}

function LastDelivery({ saved }: { saved: AlertState | null }) {
  if (!saved?.last) return null;
  const { at, status, error } = saved.last;
  return (
    <p className="ds-hint">
      Last alert ({new Date(at).toISOString().slice(0, 10)}): {status}. {error}
    </p>
  );
}

function ChatAlertsForm({ initial }: { initial: Destinations }) {
  const { saved: chat, busy, message, act } = useDestination("chat", initial);
  const [service, setService] = useState<ChatService>(chat?.service ?? "slack");
  const [enabled, setEnabled] = useState(chat?.enabled ?? false);
  const [url, setUrl] = useState("");
  const stored = chat?.service === service;

  const put = (done: string, next: object | null) =>
    act(done, write("PUT", { chat: next }), (saved) => {
      setEnabled(saved?.enabled ?? false);
      setUrl("");
    });
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    put("Chat alerts saved.", { service, enabled, ...(url ? { url } : {}) });
  }

  return (
    <form aria-label="Chat alerts" onSubmit={save}>
      <fieldset disabled={busy}>
        <SettingsRow
          label="Send to chat"
          hint="Sends each budget level once a month, even if the budget changes."
        >
          <SettingsChoice
            kind="toggle"
            label="Enabled"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
        </SettingsRow>
        <SettingsRow label="Chat service" controlId="alert-chat-service">
          <NativeSelect
            id="alert-chat-service"
            value={service}
            onChange={(event) => setService(event.target.value as ChatService)}
          >
            {Object.entries(chatServices).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </SettingsRow>
        <SettingsRow
          label="Webhook address"
          hint="Create an incoming webhook in the chat service. Paws never shows the address again."
          controlId="alert-chat-url"
        >
          <Input
            id="alert-chat-url"
            type="password"
            autoComplete="new-password"
            placeholder={stored ? "Saved" : "https://"}
            required={!stored}
            aria-describedby="alert-chat-url-hint"
            value={url}
            onInput={(event) => setUrl(event.currentTarget.value)}
          />
        </SettingsRow>
        <AlertActions
          kind="chat"
          saved={chat}
          changed={!stored || url !== "" || enabled !== chat?.enabled}
          onTest={() => act("Test message sent.", write("POST", { test: "chat" }))}
          onRemove={() => put("Chat address removed.", null)}
        />
      </fieldset>
      <Feedback message={message} />
      <LastDelivery saved={chat} />
    </form>
  );
}

const mailFields = [
  { name: "host", label: "Mail server", hint: "Paws only sends over TLS.", type: "text" },
  { name: "port", label: "Port", hint: "Usually 587 or 465.", type: "number" },
  { name: "user", label: "User name", type: "text" },
  { name: "password", label: "Password", hint: "Paws never shows it again.", type: "password" },
  { name: "sender", label: "Sender address", type: "email" },
  { name: "recipients", label: "Send to", hint: "Separate addresses with commas.", type: "text" },
] as const;

function EmailAlertsForm({ initial }: { initial: Destinations }) {
  const { saved: email, busy, message, act } = useDestination("email", initial);
  const [changed, setChanged] = useState(false);
  const [version, setVersion] = useState(0);
  const put = (done: string, next: object | null) =>
    act(done, write("PUT", { email: next }), () => {
      setChanged(false);
      setVersion(version + 1);
    });
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const text = (name: string) => String(values.get(name) ?? "").trim();
    const password = String(values.get("password") ?? "");
    put("Email alerts saved.", {
      enabled: values.has("enabled"),
      host: text("host"),
      port: Number(text("port")),
      user: text("user"),
      ...(password ? { password } : {}),
      sender: text("sender"),
      recipients: text("recipients")
        .split(/[\s,;]+/)
        .filter(Boolean),
    });
  }
  const shown = (name: (typeof mailFields)[number]["name"]) => {
    if (name === "password") return "";
    return name === "recipients" ? email?.recipients.join(", ") : email?.[name];
  };

  return (
    <form
      aria-label="Email alerts"
      className="mt-4"
      onSubmit={save}
      onInput={() => setChanged(true)}
    >
      <fieldset key={version} disabled={busy}>
        <SettingsRow label="Send by email" hint="Uses your own mail server.">
          <SettingsChoice
            kind="toggle"
            label="Enabled"
            name="enabled"
            defaultChecked={email?.enabled}
          />
        </SettingsRow>
        {mailFields.map(({ name, label, type, ...field }) => (
          <SettingsRow key={name} label={label} controlId={`alert-email-${name}`} {...field}>
            <Input
              id={`alert-email-${name}`}
              name={name}
              type={type}
              autoComplete={name === "password" ? "new-password" : "off"}
              placeholder={name === "password" && email ? "Saved" : undefined}
              required={name !== "password" || !email}
              defaultValue={shown(name)}
              aria-describedby={"hint" in field ? `alert-email-${name}-hint` : undefined}
            />
          </SettingsRow>
        ))}
        <AlertActions
          kind="email"
          saved={email}
          changed={changed}
          onTest={() => act("Test email sent.", write("POST", { test: "email" }))}
          onRemove={() => put("Mail server removed.", null)}
        />
      </fieldset>
      <Feedback message={message} />
      <LastDelivery saved={email} />
    </form>
  );
}

function BudgetAlerts() {
  const { data, message, retry } = useResource(loadDestinations);
  return (
    <section aria-label="Budget alerts" className="mb-4">
      <SettingsSection>Budget alerts</SettingsSection>
      <p className="ds-hint mb-3">
        Budget warnings always show on the Alerts page. Paws can also send them to a chat channel
        and by email, with the workspace name, the amount and the budget.
      </p>
      {data ? (
        <>
          <ChatAlertsForm initial={data} />
          <EmailAlertsForm initial={data} />
        </>
      ) : (
        <ResourceFeedback message={message} retry={retry} />
      )}
    </section>
  );
}

function Prices() {
  return (
    <section aria-label="Prices" className="mt-4">
      <SettingsSection>Prices</SettingsSection>
      <p className="ds-hint">
        Agent costs are what the agent reports with each turn. When a turn reports no cost, Paws
        estimates it from the token prices on models.dev. A model that models.dev doesn't list shows
        an unknown cost. VM costs come from each VM plugin. There is nothing to set here.
      </p>
    </section>
  );
}

function ExportRuns({ runs }: { runs: ExportRun[] }) {
  return runs.length === 0 ? (
    <p className="ds-hint">No exports yet.</p>
  ) : (
    <Table aria-label="Latest export runs" className="border-0 tabular-nums">
      <TableHeader>
        <TableRow>
          {["Trigger", "Days (UTC)", "Status", "Rows", "Files", "Error"].map((column) => (
            <TableHead key={column} scope="col" className="whitespace-nowrap">
              {column}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((run) => (
          <TableRow key={run.id} className="[&>td:not(:last-child)]:whitespace-nowrap">
            <TableCell>{run.trigger === "manual" ? "Manual" : "Scheduled"}</TableCell>
            <TableCell>
              {run.fromDay}
              {run.fromDay !== run.toDay && (
                <span className="block sm:inline"> to {run.toDay}</span>
              )}
            </TableCell>
            <TableCell>
              {{ running: "Running", ok: "Succeeded", failed: "Failed" }[run.status]}
            </TableCell>
            <TableCell>{formatCount(run.rows)}</TableCell>
            <TableCell>{formatCount(run.files)}</TableCell>
            <TableCell className="min-w-32 [overflow-wrap:anywhere]">{run.error}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function ExportControls({
  initialSettings,
  initialRuns,
  storageMessage,
}: {
  initialSettings: ExportSettings;
  initialRuns: ExportRun[];
  storageMessage: Message | null;
}) {
  const [saved, setSaved] = useState(initialSettings);
  const [runs, setRuns] = useState(initialRuns);
  const [busy, setBusy] = useState<"save" | "check" | "run" | null>(null);
  const [settingsMessage, setSettingsMessage] = useState<Message | null>(null);
  const [runMessage, setRunMessage] = useState<Message | null>(null);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    setBusy("save");
    setSettingsMessage(null);
    try {
      const updated = await request<ExportSettings>(
        EXPORT,
        write("PUT", { enabled: values.has("enabled") }),
      );
      setSaved(updated);
      setSettingsMessage({ text: "Export settings saved." });
    } catch (cause) {
      setSettingsMessage(failure(cause));
    } finally {
      setBusy(null);
    }
  }

  async function check() {
    setBusy("check");
    setSettingsMessage(null);
    try {
      await request(CHECK, write("POST"));
      setSettingsMessage({ text: "S3 connection successful." });
    } catch (cause) {
      setSettingsMessage(failure(cause));
    } finally {
      setBusy(null);
    }
  }

  async function exportNow(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const from = String(values.get("from"));
    const to = String(values.get("to"));
    const span = Date.parse(to) - Date.parse(from);
    if (!(span >= 0 && span < 92 * DAY_MS)) {
      setRunMessage({ text: "Choose a range of 1 to 92 days in UTC.", error: true });
      return;
    }
    setBusy("run");
    setRunMessage(null);
    try {
      const run = await request<ExportRun>(RUN, write("POST", { from, to }));
      setRuns((previous) => [run, ...previous.filter(({ id }) => id !== run.id)].slice(0, 50));
      setRunMessage(run.error ? { text: run.error, error: true } : { text: "Export completed." });
    } catch (cause) {
      setRunMessage(failure(cause));
    } finally {
      setBusy(null);
    }
  }

  const storageHref = routeHref({ view: "workspace", page: "storage" });
  return (
    <>
      <form
        aria-label="Daily export settings"
        onSubmit={(event) => void save(event).catch((cause) => setSettingsMessage(failure(cause)))}
      >
        <fieldset disabled={busy !== null || storageMessage !== null}>
          <SettingsRow label="Daily export" hint="Runs at 01:00 UTC.">
            <SettingsChoice
              kind="toggle"
              label="Enabled"
              name="enabled"
              defaultChecked={saved.enabled}
            />
          </SettingsRow>
          <div className="flex flex-wrap gap-2 border-t border-border pt-3">
            <Button type="submit" size="sm">
              {busy === "save" ? "Saving…" : "Save export settings"}
            </Button>
            <Button
              type="button"
              variant="neutral"
              size="sm"
              onClick={() => void check().catch((cause) => setSettingsMessage(failure(cause)))}
              aria-describedby="export-check-hint"
            >
              {busy === "check" ? "Checking…" : "Check connection"}
            </Button>
          </div>
          <Feedback message={settingsMessage} />
        </fieldset>
        <p id="export-check-hint" className="ds-hint">
          Exports go to <code>paws/costs/</code> in the storage bucket set in{" "}
          <a className="text-[var(--accent)] underline" href={storageHref}>
            Settings › Storage
          </a>
          .
        </p>
        <Feedback message={storageMessage} />
      </form>
      <form
        aria-label="Export now"
        className="mt-4 border-t border-border pt-3"
        onSubmit={(event) => void exportNow(event).catch((cause) => setRunMessage(failure(cause)))}
      >
        <h3 className="mb-2 font-semibold">Export now</h3>
        <p className="ds-hint mb-2">Choose up to 92 days in UTC, including both dates.</p>
        <fieldset className="flex flex-wrap items-end gap-3" disabled={busy !== null}>
          <label className="grid gap-1">
            From day
            <Input name="from" type="date" required />
          </label>
          <label className="grid gap-1">
            To day
            <Input name="to" type="date" required />
          </label>
          <Button type="submit" size="sm">
            {busy === "run" ? "Exporting…" : "Export now"}
          </Button>
        </fieldset>
        <Feedback message={runMessage} />
      </form>
      <div className="mt-4 border-t border-border pt-3">
        <h3 className="mb-2 font-semibold">Latest runs</h3>
        <ExportRuns runs={runs} />
      </div>
    </>
  );
}

function StoppedExport() {
  const [off, setOff] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const turnOff = () =>
    void request<ExportSettings>(EXPORT, write("PUT", { enabled: false })).then(
      () => setOff(true),
      (cause) => setMessage(failure(cause)),
    );
  if (off) return <p className="ds-hint">Daily export is off.</p>;
  return (
    <SettingsRow
      label="Daily export"
      hint="It has stopped because its plugin isn't running. Install the cost export plugin under Workspace › Plugins, or turn the export off."
    >
      <Button variant="neutral" size="sm" onClick={turnOff}>
        Turn off
      </Button>
      <Feedback message={message} />
    </SettingsRow>
  );
}

function ExportToS3() {
  const { data, message, retry } = useResource(loadExport);
  const plugin = data?.[0].plugin;
  const [label, setLabel] = useState<string>();
  useEffect(() => {
    if (!plugin) return;
    let active = true;
    void loadPlugins().then((plugins) => {
      if (active) setLabel(plugins.find(({ id }) => id === plugin)?.label);
    });
    return () => {
      active = false;
    };
  }, [plugin]);
  const missing = data?.[0].available === false;
  if (missing && !data[0].enabled) return null;
  return (
    <section aria-label="Export to S3" className="mt-4 min-w-0">
      <SettingsSection>Export to S3</SettingsSection>
      {missing ? (
        <StoppedExport />
      ) : data ? (
        <ExportControls
          initialSettings={data[0]}
          initialRuns={data[1].runs}
          storageMessage={data[2]}
        />
      ) : (
        <ResourceFeedback message={message} retry={retry} />
      )}
      {plugin && label && (
        <p className="ds-hint" data-plugin-links="">
          Plugin:{" "}
          <a className="text-[var(--accent)] underline" href={pluginHref(plugin)}>
            {label}
          </a>
        </p>
      )}
    </section>
  );
}

export function CostsSettings({ admin }: { admin: boolean }) {
  return (
    <div className="@container/settings min-w-0">
      {admin && <MonthlyBudget />}
      {admin && <BudgetAlerts />}
      <Prices />
      {admin && <ExportToS3 />}
    </div>
  );
}
