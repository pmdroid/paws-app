import { pluginHref, routeHref } from "./route";
import { useEffect, useState, type FormEvent } from "react";
import { readCsrfToken } from "./csrf";
import { Button } from "./ui/button";
import { SettingsChoice, SettingsRow, SettingsSection } from "./ui/design";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";

const BUDGET = "/api/settings/cost-budget";
const DESTINATIONS = "/api/settings/alert-destinations";

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error ?? `Request failed (${response.status}).`);
  if (result === null) throw new Error("The server returned an empty or invalid response.");
  return result as T;
}

export function write(method: "PUT" | "POST", body?: object): RequestInit {
  return {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-paws-csrf": readCsrfToken(document),
    },
    body: body && JSON.stringify(body),
  };
}

export type Message = { text: string; error?: boolean };
export const failure = (cause: unknown): Message => ({
  text: String((cause as Error).message),
  error: true,
});

export function Feedback({ message }: { message: Message | null }) {
  return (
    message && (
      <p className="ds-hint break-words" role={message.error ? "alert" : "status"}>
        {message.text}
      </p>
    )
  );
}

export function useResource<T>(load: (signal: AbortSignal) => Promise<T>) {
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

export function ResourceFeedback({
  message,
  retry,
}: {
  message: Message | null;
  retry: () => void;
}) {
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

type Budget = { monthlyUsd: number | null };
export const loadBudget = (signal: AbortSignal) => request<Budget>(BUDGET, { signal });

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

type ChatAdapter = {
  services: { id: string; label: string }[];
  webhook: { label: string; hint: string };
};
type EmailAdapter = {
  fields: {
    name: keyof MailServer | "password";
    label: string;
    type: "text" | "number" | "email" | "password";
    hint?: string | undefined;
  }[];
};
type Destination = "chat" | "email";
type LastAlert = { status: string; error: string | null; at: number } | null;
type AlertState = { enabled: boolean; last: LastAlert };
type MailServer = {
  host: string;
  port: number;
  user: string;
  sender: string;
  recipients: string[];
};
export type Destinations = {
  adapters: { chat: ChatAdapter | null; email: EmailAdapter | null };
  chat: (AlertState & { service: string }) | null;
  email: (AlertState & MailServer) | null;
};
const loadDestinations = (signal: AbortSignal) => request<Destinations>(DESTINATIONS, { signal });

function useDestination<K extends Destination>(kind: K, initial: Destinations) {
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
  kind: Destination;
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

function ChatAlertsForm({ initial, adapter }: { initial: Destinations; adapter: ChatAdapter }) {
  const { saved: chat, busy, message, act } = useDestination("chat", initial);
  const [service, setService] = useState(chat?.service ?? adapter.services[0]!.id);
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
            onChange={(event) => setService(event.target.value)}
          >
            {adapter.services.map(({ id: value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </SettingsRow>
        <SettingsRow
          label={adapter.webhook.label}
          hint={adapter.webhook.hint}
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

function EmailAlertsForm({ initial, adapter }: { initial: Destinations; adapter: EmailAdapter }) {
  const mailFields = adapter.fields;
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

function MissingAlerts({ kind, initial }: { kind: Destination; initial: Destinations }) {
  const { saved, busy, message, act } = useDestination(kind, initial);
  const label = kind === "chat" ? "Chat alerts" : "Email alerts";
  return (
    <div className="mb-3">
      <SettingsRow
        label={label}
        hint={
          saved?.enabled
            ? "Delivery is paused. Queued alerts will resume when the plugin is available."
            : "Install and enable this plugin to send budget warnings."
        }
      >
        <a
          className="text-[var(--accent)] underline"
          href={routeHref({ view: "workspace", page: "plugins" })}
        >
          Open Plugins
        </a>
        {saved?.enabled && (
          <Button
            type="button"
            variant="neutral"
            size="sm"
            disabled={busy}
            onClick={() => act("Alerts turned off.", write("PUT", { disable: kind }))}
          >
            Turn off
          </Button>
        )}
      </SettingsRow>
      <Feedback message={message} />
      <LastDelivery saved={saved} />
    </div>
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
          {data.adapters.chat ? (
            <ChatAlertsForm initial={data} adapter={data.adapters.chat} />
          ) : (
            <MissingAlerts kind="chat" initial={data} />
          )}
          {data.adapters.email ? (
            <EmailAlertsForm initial={data} adapter={data.adapters.email} />
          ) : (
            <MissingAlerts kind="email" initial={data} />
          )}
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

function CostExport() {
  return (
    <section aria-label="Cost export" className="mt-4">
      <SettingsSection>Cost export</SettingsSection>
      <p className="ds-hint">
        Paws can copy each day's costs to your S3 storage. Turn that on, check it and see the latest
        runs on the page of the{" "}
        <a className="text-[var(--accent)] underline" href={pluginHref("exporter:parquet")}>
          Cost export
        </a>{" "}
        plugin.
      </p>
    </section>
  );
}

export function CostsSettings({ admin }: { admin: boolean }) {
  return (
    <div className="@container/settings min-w-0">
      {admin && <MonthlyBudget />}
      {admin && <BudgetAlerts />}
      <Prices />
      {admin && <CostExport />}
    </div>
  );
}
