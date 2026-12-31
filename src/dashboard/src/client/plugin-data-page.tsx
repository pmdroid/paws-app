import { ArrowDown, ArrowUp, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  type PluginField,
  type PluginPage,
  type PluginPageProblem,
  type PluginPageResponse,
  type PluginPageRow,
  type PluginPressResponse,
  type PluginPressEntry,
  type PluginRowResponse,
} from "../plugin-pages";
import { RowButtons } from "./plugin-page-buttons";
import { RowHelper } from "./plugin-page-helper";
import { pluginPageRequest, type Answer, type Problem } from "./plugin-page-requests";
import { FieldValue, fieldLabel, isLong, optionsOf, Time, WorkLink } from "./plugin-page-values";
import { routeHref } from "./route";
import { settingsAreEditable } from "./settings-pages";
import { Button } from "./ui/button";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";

/* Why: The last answer stays on screen while the next one loads, so the page doesn't jump. */
function useRead<T>(path: string | null) {
  type Read = { path: string; answer: Answer<T>; stale?: string };
  const [state, setState] = useState<Read | null>(null);
  const [attempt, again] = useState(0);
  useEffect(() => {
    if (path === null) return;
    const abort = new AbortController();
    void pluginPageRequest<T>(path, { signal: abort.signal }).then((answer) => {
      if (abort.signal.aborted) return;
      /* Why: What a person has open or typed must not vanish because one reload got no answer. */
      setState((before) =>
        before?.path === path && "value" in before.answer && "error" in answer && !answer.problem
          ? { ...before, stale: answer.error }
          : { path, answer },
      );
    });
    return () => abort.abort();
  }, [path, attempt]);
  return {
    answer: state?.answer,
    stale: state?.stale,
    loading: state?.path !== path,
    reload: () => again((count) => count + 1),
  };
}

const HEADINGS: Record<PluginPageProblem, string> = {
  no_access: "You can't open this page",
  off: "This plugin is off",
  failed: "This plugin didn't start",
  removed: "This page doesn't exist",
  no_row: "This row isn't here",
  invalid: "This address doesn't work",
  refused: "This didn't work",
};

function Message({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="wp-empty pp-message">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

function Failed({ problem, error, retry }: Problem & { retry(): void }) {
  const fixable = settingsAreEditable() && (problem === "off" || problem === "failed");
  return (
    <div role="alert">
      <Message title={problem ? HEADINGS[problem] : "This page didn't load"}>
        <p>{error}</p>
        {!problem && (
          <Button type="button" onClick={retry}>
            Try again
          </Button>
        )}
        {fixable && (
          <a className="pp-link" href={routeHref({ view: "workspace", page: "plugins" })}>
            Open Plugins
          </a>
        )}
      </Message>
    </div>
  );
}

/* Why: The address holds what the server reads, plus the open row. So a copied address shows the same rows. */
function withParams(search: string, change: Record<string, string | null>): string {
  const params = new URLSearchParams(search);
  for (const [name, value] of Object.entries(change))
    if (value === null) params.delete(name);
    else params.set(name, value);
  return params.size ? `?${params.toString()}` : "";
}

function Filters({
  page,
  search,
  show,
}: {
  page: PluginPage;
  search: string;
  show(search: string): void;
}) {
  const params = new URLSearchParams(search);
  const shown = page.fields.filter(({ name }) => page.filters.includes(name));
  return shown.map((field) => {
    const key = `is.${field.name}`;
    const label = fieldLabel(field);
    return (
      <label key={key} className="pp-filter">
        <span>{label}</span>
        <NativeSelect
          size="sm"
          value={params.get(key) ?? ""}
          onChange={(event) => show(withParams(search, { [key]: event.target.value || null }))}
        >
          <NativeSelectOption value="">All</NativeSelectOption>
          {optionsOf(field).map(({ value, label: option }) => (
            <NativeSelectOption key={String(value)} value={String(value)}>
              {option}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
    );
  });
}

function ColumnHead({
  field,
  page,
  search,
  href,
}: {
  field: PluginField;
  page: PluginPage;
  search: string;
  href(search: string): string;
}) {
  const label = fieldLabel(field);
  if (field.kind === "work") return <TableHead>{label}</TableHead>;
  const params = new URLSearchParams(search);
  const by = params.get("sort");
  const sort = by ? { by, order: params.get("order") === "down" ? "down" : "up" } : page.sort;
  const order = sort?.by === field.name ? sort.order : null;
  const Arrow = order === "down" ? ArrowDown : ArrowUp;
  const next = { sort: field.name, order: order === "up" ? "down" : "up" };
  return (
    <TableHead aria-sort={order ? (order === "up" ? "ascending" : "descending") : undefined}>
      <a className="pp-sort" href={href(withParams(search, next))}>
        {label}
        {order && <Arrow size={12} aria-hidden="true" />}
      </a>
    </TableHead>
  );
}

function Rows({
  page,
  rows,
  open,
  search,
  href,
}: {
  page: PluginPage;
  rows: PluginPageRow[];
  open: string | null;
  search: string;
  href(search: string): string;
}) {
  const columns = page.columns.map((name) => page.fields.find((field) => field.name === name)!);
  /* Why: A cell with a link of its own can't also open the row. */
  const opener = columns.find(({ kind }) => kind !== "link" && kind !== "work");
  return (
    <Table className="pp-table" aria-label={page.title}>
      <TableHeader>
        <TableRow>
          {!opener && <TableHead>Row</TableHead>}
          {columns.map((field) => (
            <ColumnHead key={field.name} {...{ field, page, search, href }} />
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => {
          const id = String(row.id);
          const link = (text: ReactNode) => (
            <a
              className="pp-open"
              data-row={id}
              href={href(withParams(search, { row: id }))}
              aria-current={open === id || undefined}
            >
              {text}
            </a>
          );
          return (
            <TableRow key={id} data-state={open === id ? "selected" : undefined}>
              {!opener && <TableCell>{link("Open")}</TableCell>}
              {columns.map((field) => (
                <TableCell key={field.name} data-kind={field.kind}>
                  {field === opener ? (
                    link(
                      row.values[field.name] === undefined ? (
                        "Open"
                      ) : (
                        <FieldValue field={field} row={row} />
                      ),
                    )
                  ) : (
                    <FieldValue field={field} row={row} />
                  )}
                </TableCell>
              ))}
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

const RESULTS: Record<PluginPressEntry["kind"], string> = {
  ...{ saved: "saved", done: "done", refused: "refused", failed: "failed" },
  ...{ conflict: "not saved, the row had changed", uncertain: "nobody knows the result" },
};

function Details({ page, row, presses }: PluginRowResponse) {
  const long = (field: PluginField) => field.kind === "text" && isLong(row.values[field.name]);
  return (
    <>
      <dl className="pp-values">
        {page.fields.map((field) => (
          <div key={field.name} data-long={long(field) || undefined}>
            <dt>{fieldLabel(field)}</dt>
            <dd>
              <FieldValue field={field} row={row} />
            </dd>
          </div>
        ))}
        {row.repository && (
          <div>
            <dt>Repository</dt>
            <dd>{row.repository}</dd>
          </div>
        )}
      </dl>
      {row.items.length > 0 && (
        <section aria-label="Linked work">
          <h3>Linked work</h3>
          <ul>
            {row.items.map((work) => (
              <li key={work.key}>
                <WorkLink work={work} />
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-label="History">
        <h3>History</h3>
        <ul className="pp-history">
          {presses.map(({ at, person, button, kind }) => (
            <li key={`${at} ${person} ${button}`}>
              {person} pressed {button}, {RESULTS[kind]} <Time at={at} />
            </li>
          ))}
          {row.updatedAt > row.createdAt && (
            <li>
              Changed <Time at={row.updatedAt} />
            </li>
          )}
          <li>
            Added <Time at={row.createdAt} />
          </li>
        </ul>
      </section>
    </>
  );
}

function OpenRow({
  plugin,
  id,
  close,
  latest,
  changed,
}: {
  plugin: string;
  id: string;
  close: string;
  latest: Latest;
  changed(row: number, now: PluginPageRow | null): void;
}) {
  const { answer, stale, reload } = useRead<PluginRowResponse>(
    `/${encodeURIComponent(plugin)}/rows/${encodeURIComponent(id)}`,
  );
  const pressed = (press: PluginPressResponse | null) => {
    if (press) changed(Number(id), press.row);
    reload();
  };
  /* Why: A helper changes the row on its own, so the list takes over what the details found. */
  const found = answer && "value" in answer ? answer.value.row : null;
  const tell = useRef(changed);
  tell.current = changed;
  useEffect(() => {
    if (found) tell.current(found.id, found);
  }, [found]);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
    return () => {
      if (document.activeElement === document.body)
        document.querySelector<HTMLElement>(`[data-row="${Number(id)}"]`)?.focus();
    };
  }, [id]);
  return (
    <aside className="wp-rail pp-details" aria-labelledby="pp-details-title">
      <header>
        <h2 id="pp-details-title" ref={heading} tabIndex={-1}>
          Details
        </h2>
        <a className="pp-close" href={close} aria-label="Close details">
          <X size={16} aria-hidden="true" />
        </a>
      </header>
      {!answer ? (
        <p role="status">Loading this row…</p>
      ) : "value" in answer ? (
        <>
          {stale && (
            <p role="alert">
              {stale} These details can be old.{" "}
              <Button type="button" variant="outline" size="sm" onClick={reload}>
                Load again
              </Button>
            </p>
          )}
          <RowHelper {...{ plugin, reload }} row={answer.value.row} />
          <RowButtons
            {...{ plugin, changed: pressed }}
            buttons={answer.value.page.buttons}
            row={newest(latest, answer.value.row) ?? answer.value.row}
          />
          <Details {...answer.value} row={newest(latest, answer.value.row) ?? answer.value.row} />
        </>
      ) : (
        <Failed {...answer} retry={reload} />
      )}
    </aside>
  );
}

/* Why: After a press the list takes over only this row. Reading all of it again would lose the person's place. */
type Latest = ReadonlyMap<number, PluginPageRow | null>;
function newest(latest: Latest, row: PluginPageRow): PluginPageRow | null {
  const now = latest.get(row.id);
  return now === undefined || (now && now.revision <= row.revision) ? row : now;
}

function useRows(plugin: string, query: string) {
  const path = `/${encodeURIComponent(plugin)}${query}`;
  const first = useRead<PluginPageResponse>(path);
  type More = { of: PluginPageResponse; rows: PluginPageRow[]; next: string | null };
  const [more, setMore] = useState<More | null>(null);
  const [state, setState] = useState<{ busy: boolean; of?: unknown; error?: string }>({
    busy: false,
  });
  const start = first.answer && "value" in first.answer ? first.answer.value : null;
  const added = more?.of === start ? more : null;
  const next = added ? added.next : (start?.next ?? null);
  const showMore = async () => {
    if (!start || !next || state.busy) return;
    setState({ busy: true });
    const answer = await pluginPageRequest<PluginPageResponse>(
      `/${encodeURIComponent(plugin)}${withParams(query, { after: next })}`,
      { signal: AbortSignal.timeout(30_000) },
    );
    setState({ busy: false, ...("value" in answer ? {} : { of: start, error: answer.error }) });
    if (!("value" in answer)) return;
    /* Why: A row that changed in between can stand on both pages. */
    const seen = new Set([...start.rows, ...(added?.rows ?? [])].map(({ id }) => id));
    setMore({
      ...{ of: start, next: answer.value.next },
      rows: [...(added?.rows ?? []), ...answer.value.rows.filter(({ id }) => !seen.has(id))],
    });
  };
  const [latest, setLatest] = useState<Latest>(new Map());
  return {
    ...{ ...first, latest },
    changed: (id: number, row: PluginPageRow | null) =>
      setLatest((before) => {
        const last = before.get(id);
        const older = row && last && last.revision > row.revision;
        return older ? before : new Map(before).set(id, row);
      }),
    rows: [...(start?.rows ?? []), ...(added?.rows ?? [])].flatMap(
      (row) => newest(latest, row) ?? [],
    ),
    more: {
      busy: state.busy,
      error: state.of === start ? state.error : undefined,
      next,
      show: () => void showMore(),
    },
  };
}

export function PluginDataPage({
  plugin,
  search,
  show,
}: {
  plugin: string;
  search: string;
  show(search: string): void;
}) {
  const query = withParams(search, { row: null });
  const { answer, loading, reload, rows, more, latest, changed } = useRows(plugin, query);
  const open = new URLSearchParams(search).get("row");
  const href = (next: string) => routeHref({ view: "page", plugin }) + next;
  if (!answer)
    return (
      <p className="wp-empty" role="status">
        Loading…
      </p>
    );
  if (!("value" in answer)) return <Failed {...answer} retry={reload} />;
  const { page, total } = answer.value;
  const all = Object.fromEntries(page.filters.map((name) => [`is.${name}`, null]));
  const filtered = withParams(search, all) !== withParams(search, {});
  return (
    <div className="wp-view pp-page" aria-busy={loading}>
      <h1 className="sr-only">{page.title}</h1>
      <div className="line wp-tools pp-tools">
        <Filters {...{ page, search, show }} />
        <p role="status" className="ds-count">
          {new Intl.NumberFormat().format(total)} {total === 1 ? "row" : "rows"}
        </p>
      </div>
      <div className={open ? "wp-split" : undefined}>
        <div className="pp-list">
          {rows.length > 0 ? (
            <Rows {...{ page, rows, open, search, href }} />
          ) : (
            <Message title={filtered ? "No row matches these filters" : "There are no rows yet"}>
              {filtered && (
                <a className="pp-link" href={href(withParams(search, all))}>
                  Show all rows
                </a>
              )}
            </Message>
          )}
          {more.error && <p role="alert">{more.error}</p>}
          {more.next && (
            <Button type="button" variant="outline" disabled={more.busy} onClick={more.show}>
              Show more
            </Button>
          )}
        </div>
        {open && (
          <OpenRow
            key={open}
            {...{
              plugin,
              id: open,
              latest,
              changed,
              close: href(withParams(search, { row: null })),
            }}
          />
        )}
      </div>
    </div>
  );
}
