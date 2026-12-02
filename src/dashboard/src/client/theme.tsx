import { createElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import parse, {
  attributesToProps,
  domToReact,
  Element,
  type DOMNode,
  type HTMLReactParserOptions,
} from "html-react-parser";
import { buttonVariants } from "./ui/button";
import { focusFilterOnSlash } from "./shortcuts";
import { FilterField, GridRow, StatusGlyph } from "./ui/design";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";
import { Textarea } from "./ui/textarea";
import { Badge } from "./ui/badge";
import { Card } from "./ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "./ui/table";
import { cn } from "./ui/utils";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "./ui/tabs";

const SETTINGS_SECTION_LAYOUT =
  "grid min-w-0 grid-cols-1 items-start gap-6 lg:grid-cols-[16rem_minmax(0,1fr)] [&>*]:min-w-0 [&>p]:col-span-full [&>button]:col-span-full [&>button]:justify-self-start [&_p]:max-w-prose [&_:is(input,textarea,[data-slot=native-select-wrapper])]:max-w-2xl [&_:is(.col,form,fieldset,.settings-label)>:is(button,a.btn)]:self-start";

const roots = new WeakMap<globalThis.Element, Root>();
let revision = 0;

type TextField = HTMLInputElement | HTMLTextAreaElement;

type HeldField = {
  key: string;
  value: string;
  initial: string;
  focused: boolean;
  selection: [number | null, number | null, "forward" | "backward" | "none" | null] | null;
};

const SKIPPED_INPUTS = new Set(["checkbox", "radio", "file", "hidden", "submit", "button"]);
const editableInitial = new WeakMap<globalThis.Element, string>();

function textField(field: HTMLElement): field is TextField {
  return field.tagName === "INPUT" || field.tagName === "TEXTAREA";
}

function editableFields(root: globalThis.Element): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("input, textarea, [contenteditable]")].filter(
    (field) =>
      field.tagName === "INPUT"
        ? !SKIPPED_INPUTS.has((field as HTMLInputElement).type)
        : field.tagName === "TEXTAREA" || field.isContentEditable === true,
  );
}

function fieldKey(field: HTMLElement): string | null {
  if (field.id) return `#${field.id}`;
  const name = field.getAttribute("name");
  const form = field.closest("form");
  if (!name || !form) return null;
  if (form.id) return `${form.id}|${name}`;
  const data = [...form.attributes].find((attribute) => attribute.name.startsWith("data-"));
  return data ? `${data.name}=${data.value}|${name}` : null;
}

function fieldValue(field: HTMLElement): [string, string] {
  if (textField(field)) return [field.value, field.defaultValue];
  const text = field.textContent ?? "";
  return [text, editableInitial.get(field) ?? text];
}

function uniqueFields(fields: HTMLElement[]): Map<string, HTMLElement> {
  const byKey = new Map<string, HTMLElement | null>();
  for (const field of fields) {
    const key = fieldKey(field);
    if (key) byKey.set(key, byKey.has(key) ? null : field);
  }
  return new Map([...byKey].filter((entry): entry is [string, HTMLElement] => entry[1] !== null));
}

function captureFields(root: globalThis.Element): HeldField[] {
  const active = document.activeElement;
  return [...uniqueFields(editableFields(root))].flatMap(([key, field]) => {
    const [value, initial] = fieldValue(field);
    const focused = field === active;
    if (!focused && value === initial) return [];
    let selection: HeldField["selection"] = null;
    try {
      if (focused && textField(field))
        selection = [field.selectionStart, field.selectionEnd, field.selectionDirection];
    } catch {
      selection = null;
    }
    return [{ key, value, initial, focused, selection }];
  });
}

function restoreFields(root: globalThis.Element, held: HeldField[]): void {
  const fields = editableFields(root);
  for (const field of fields)
    if (!textField(field)) editableInitial.set(field, field.textContent ?? "");
  if (held.length === 0) return;
  const byKey = uniqueFields(fields);
  for (const entry of held) {
    const field = byKey.get(entry.key);
    if (!field) continue;
    const [value, initial] = fieldValue(field);
    if (initial === entry.initial && value !== entry.value) {
      if (textField(field)) field.value = entry.value;
      else field.textContent = entry.value;
    }
    if (!entry.focused) continue;
    field.focus({ preventScroll: true });
    if (!entry.selection || !textField(field) || field.value !== entry.value) continue;
    try {
      field.setSelectionRange(
        entry.selection[0],
        entry.selection[1],
        entry.selection[2] ?? undefined,
      );
    } catch {
      continue;
    }
  }
}

const revealing = new WeakSet<globalThis.Element>();

export function openEnclosingDetails(element: globalThis.Element): HTMLDetailsElement[] {
  const start = element.tagName === "SUMMARY" ? element.parentElement?.parentElement : element;
  const opened: HTMLDetailsElement[] = [];
  for (let at = start?.closest("details"); at; at = at.parentElement?.closest("details"))
    if (!(at as HTMLDetailsElement).open) {
      (at as HTMLDetailsElement).open = true;
      opened.push(at as HTMLDetailsElement);
    }
  return opened;
}

function sameControl(
  root: globalThis.Element,
  active: globalThis.Element | null,
): ((element: globalThis.Element) => boolean) | null {
  if (!active || active === root || !root.contains(active)) return null;
  const details = active.tagName === "SUMMARY" ? (active.parentElement?.id ?? "") : "";
  if (details)
    return (element) => element.tagName === "SUMMARY" && element.parentElement?.id === details;
  if (active.id) return (element) => element.id === active.id;
  const name = active.getAttribute("name");
  const form = active.closest("form")?.id;
  if (!name || !form) return null;
  const value = active.getAttribute("value");
  return (element) =>
    element.getAttribute("name") === name &&
    element.getAttribute("value") === value &&
    element.closest("form")?.id === form;
}

export function renderMarkup(
  root: globalThis.Element,
  html: string,
  { preserveEdits = true } = {},
): void {
  const held = preserveEdits && typeof document !== "undefined" ? captureFields(root) : [];
  const opened = [...root.querySelectorAll("details[id][open]")].map((details) => details.id);
  const refocus = sameControl(
    root,
    typeof document === "undefined" ? null : document.activeElement,
  );
  if (!revealing.has(root)) {
    revealing.add(root);
    root.addEventListener(
      "invalid",
      (event) => openEnclosingDetails(event.target as globalThis.Element),
      true,
    );
  }
  for (const child of root.querySelectorAll("*")) {
    const mounted = roots.get(child);
    if (!mounted) continue;
    flushSync(() => mounted.unmount());
    roots.delete(child);
  }
  let reactRoot = roots.get(root);
  if (!reactRoot) {
    reactRoot = createRoot(root);
    roots.set(root, reactRoot);
  }
  const content = themedMarkup(html);
  flushSync(() =>
    reactRoot.render(
      ["DETAILS", "P", "SPAN"].includes(root.tagName) ? (
        content
      ) : (
        <div
          key={++revision}
          className={
            root.classList.contains("settings-section")
              ? SETTINGS_SECTION_LAYOUT
              : root.classList.contains("row")
                ? "flex min-w-0 flex-wrap items-center gap-3"
                : root.id === "top"
                  ? "flex w-full flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
                  : "flex min-w-0 flex-col gap-6 [overflow-wrap:anywhere]"
          }
        >
          {content}
        </div>
      ),
    ),
  );
  for (const id of opened) {
    const details = root.querySelector<HTMLDetailsElement>(`details[id="${id}"]`);
    if (details) details.open = true;
  }
  if (refocus)
    [...root.querySelectorAll<HTMLElement>("summary, [id], [name]")]
      .find(refocus)
      ?.focus({ preventScroll: true });
  restoreFields(root, held);
}

export function themedMarkup(html: string): ReactNode {
  return parse(html, options);
}

function ViewTabs({ node }: { node: Element }) {
  const panels = node.children.filter(
    (child): child is Element => child instanceof Element && Boolean(child.attribs["data-tab"]),
  );
  return (
    <Tabs
      className="@container"
      defaultValue={node.attribs["data-selected"]}
      onValueChange={(value) => {
        document.dispatchEvent(new CustomEvent("paws:epic-view", { detail: value }));
      }}
    >
      <TabsList aria-label={node.attribs["aria-label"] ?? "View"} className="mb-4 max-w-full">
        {panels.map((panel) => (
          <TabsTrigger
            key={panel.attribs["data-tab"]}
            value={panel.attribs["data-tab"]!}
            className="min-h-control px-4"
          >
            {panel.attribs["data-label"]}
          </TabsTrigger>
        ))}
      </TabsList>
      {panels.map((panel) => (
        <TabsContent key={panel.attribs["data-tab"]} value={panel.attribs["data-tab"]!}>
          {domToReact(panel.children as DOMNode[], options)}
        </TabsContent>
      ))}
    </Tabs>
  );
}

function replace(node: DOMNode): ReactElement | undefined {
  if (!(node instanceof Element)) return;
  const { name, attribs } = node;
  if ("data-design-primitive" in attribs)
    return <>{domToReact(node.children as DOMNode[], designOptions)}</>;
  if ("data-view-tabs" in attribs) return <ViewTabs node={node} />;
  const classes = new Set((attribs.class ?? "").split(/\s+/));
  const has = (...names: string[]) => names.some((value) => classes.has(value));
  const props = attributesToProps(attribs);
  delete props.style;
  const children = () => domToReact(node.children as DOMNode[], options);
  const styled = (className: string) =>
    createElement(name, { ...props, className: cn(attribs.class, className) }, children());
  if ("data-issue-glyph" in attribs)
    return (
      <StatusGlyph
        state={attribs["data-issue-glyph"] as Parameters<typeof StatusGlyph>[0]["state"]}
        glyphOnly={!("data-label" in attribs)}
      />
    );
  if (has("issue-line"))
    return (
      <GridRow className={attribs.class} role={attribs.role}>
        {children()}
      </GridRow>
    );
  if (name === "svg")
    return createElement(
      "svg",
      { ...props, width: attribs.width ?? 16, height: attribs.height ?? 16, "aria-hidden": true },
      children(),
    );
  if (name === "input") {
    if (props.value !== undefined) props.defaultValue = props.value;
    delete props.value;
    if (attribs.type === "checkbox" || attribs.type === "radio") {
      if (props.checked !== undefined) props.defaultChecked = props.checked;
      delete props.checked;
      return createElement("input", {
        ...props,
        className:
          "size-5 shrink-0 accent-foreground focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring",
      });
    }
    if (attribs.type === "hidden") return createElement("input", props);
    return (
      <Input
        {...props}
        className={cn(
          props.className as string | undefined,
          attribs.type === "number" && inSettingsField(node) && "w-28 shrink-0",
          has("concurrency-input") && "w-16",
        )}
      />
    );
  }
  if (name === "select") {
    const choices = node.children.filter(
      (child): child is Element => child instanceof Element && child.name === "option",
    );
    const selected = choices.find((choice) => "selected" in choice.attribs) ?? choices[0];
    const value =
      selected?.attribs.value ??
      selected?.children.map((child) => ("data" in child ? child.data : "")).join("");
    return (
      <NativeSelect {...props} defaultValue={value}>
        {choices.map((choice, index) => (
          <option key={index} value={choice.attribs.value} disabled={"disabled" in choice.attribs}>
            {domToReact(choice.children as DOMNode[])}
          </option>
        ))}
      </NativeSelect>
    );
  }
  if (name === "textarea")
    return (
      <Textarea
        {...props}
        defaultValue={node.children.map((child) => ("data" in child ? child.data : "")).join("")}
      />
    );
  if ((name === "button" && has("issue-more")) || (name === "a" && "data-issue-link" in attribs))
    return createElement(name, props, children());
  if (name === "button") {
    if (has("chk"))
      return styled(
        "focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring",
      );
    return createElement(
      "button",
      {
        ...props,
        type: attribs.type ?? "button",
        "data-slot": "button",
        "aria-pressed":
          attribs["aria-pressed"] === "true"
            ? "true"
            : attribs["aria-pressed"] === "false"
              ? "false"
              : undefined,
        className: cn(
          attribs.class,
          buttonVariants({
            variant:
              has("seg") || attribs["data-variant"] === "ghost"
                ? "ghost"
                : has("primary") || attribs["aria-pressed"] === "true"
                  ? "default"
                  : "neutral",
            size: has("btn") ? (has("sm") ? "xs" : "sm") : "default",
          }),
          has("seg") && "text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground",
          has("destructive") && "border-current/35 text-state-failed",
        ),
      },
      children(),
    );
  }
  if (name === "a") {
    if (has("improvement-row"))
      return styled(
        "flex min-h-control min-w-0 flex-col gap-2 rounded-base border border-border bg-secondary-background px-4 py-3 no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring hover:bg-background aria-[current=true]:bg-accent",
      );
    if (has("runner-row"))
      return styled(
        "flex min-w-0 flex-col gap-3 rounded-base border border-border bg-secondary-background px-4 py-3 transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring sm:flex-row sm:items-center sm:justify-between",
      );
    if (has("node"))
      return styled(
        "flex flex-col gap-3 rounded-base border border-border bg-secondary-background p-4 transition-colors hover:bg-accent",
      );
    if (has("seg"))
      return styled(
        "inline-flex min-h-control items-center gap-2 rounded-base px-3 text-sm font-medium text-muted-foreground no-underline transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:bg-accent aria-[current=page]:text-foreground",
      );
    if (has("btn", "nav", "tab") || attribs["aria-current"])
      return styled(
        buttonVariants({
          variant: attribs["aria-current"] || has("primary", "on") ? "default" : "neutral",
          size: has("btn") && has("sm") ? "xs" : "sm",
        }),
      );
    return styled(
      has("work-title")
        ? "font-bold underline-offset-4 hover:underline"
        : "font-semibold underline decoration-1 underline-offset-4 hover:decoration-foreground",
    );
  }
  if (name === "h1" && has("sr-only")) return styled("sr-only");
  if (name === "h1" && has("issue-title")) return styled("text-xl font-semibold tracking-tight");
  if (has("timeline-dot"))
    return styled(
      cn(
        "bg-current",
        stateColor((...names) => names.includes(attribs["data-state"] ?? "")),
      ),
    );
  if (has("improvement-label")) return styled("text-sm font-normal text-muted-foreground");
  if (/^h[1-6]$/.test(name))
    return styled(
      name === "h1"
        ? "text-3xl font-heading tracking-tight sm:text-4xl"
        : name === "h2"
          ? "text-xl font-heading"
          : "text-base font-heading",
    );
  if (name === "summary" && (has("btn") || inRow(node)))
    return styled(
      cn(
        buttonVariants({ variant: has("on") ? "default" : "neutral", size: "default" }),
        "list-none [&::-webkit-details-marker]:hidden [&::marker]:content-none",
      ),
    );
  if (has("attempts")) return styled("flex items-center gap-2");
  // A segment of the issue page's time bar, as wide as its share of the item's age.
  if (has("time-seg"))
    return createElement(
      name,
      { ...props, style: { flexGrow: Number(attribs["data-ms"]) || 0 } },
      children(),
    );
  if (
    name === "i" &&
    node.parent instanceof Element &&
    (node.parent.attribs.class ?? "").split(/\s+/).includes("attempts")
  )
    return styled(
      has("f")
        ? "inline-block h-3 w-6 rounded-base border border-border bg-state-failed"
        : has("p")
          ? "inline-block h-3 w-6 rounded-base border border-border bg-state-ok"
          : "inline-block h-3 w-6 rounded-base border border-border bg-accent",
    );
  if (has("settings-label", "settings-role")) return styled("flex min-w-0 flex-col gap-4");
  if (has("crumbs")) return styled("flex flex-wrap items-center gap-2");
  if (has("sr-only")) return styled("sr-only");
  if (has("logo", "av"))
    return styled(
      "inline-block size-6 shrink-0 rounded-full bg-accent text-center text-[11px] font-semibold leading-6 text-foreground",
    );
  if (has("st", "pill"))
    return (
      <Badge
        {...props}
        variant="neutral"
        className={cn(
          attribs.class,
          "border-current/35 font-mono text-[11px]",
          stateColor(has),
          has("wrap") && "h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]",
          has("outcome") && "h-auto whitespace-normal",
        )}
      >
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
        {children()}
      </Badge>
    );
  if (has("tag", "cnt", "n", "kind", "ico", "ph"))
    return (
      <Badge
        {...props}
        variant="neutral"
        className={cn(
          attribs.class,
          has("wrap") && "h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]",
          has("outcome") && "h-auto whitespace-normal",
        )}
      >
        {children()}
      </Badge>
    );
  if (name === "code" || has("lin-id")) return styled("font-mono text-xs text-foreground");
  if (name === "img")
    return createElement("img", {
      ...props,
      className: "h-auto max-w-full rounded-base border border-border",
    });
  if (has("log", "scroll"))
    return createElement(
      "div",
      {
        ...props,
        "data-log": attribs["data-log"],
        tabIndex: 0,
        className:
          "max-h-120 overflow-auto rounded-base border border-border bg-secondary-background p-3 font-mono text-xs",
      },
      children(),
    );
  if (name === "pre")
    return styled(
      "max-h-120 overflow-auto rounded-base border border-border bg-secondary-background p-4 font-mono text-xs",
    );
  if (name === "table")
    return (
      <Table
        {...props}
        className={cn(
          has("runner-history", "merge-table", "members-table") && "[overflow-wrap:normal]",
          has("runner-history") &&
            "max-sm:[&_td]:px-3 max-sm:[&_th]:px-3 [&_.lin-id]:whitespace-nowrap",
          has("audit-table") &&
            "[overflow-wrap:normal] [&_td]:align-top [&_td:nth-child(3)]:whitespace-nowrap [&_td:last-child]:[overflow-wrap:anywhere] max-sm:[&_thead]:sr-only max-sm:[&_tbody_tr]:flex max-sm:[&_tbody_tr]:flex-wrap max-sm:[&_tbody_tr]:gap-x-2 max-sm:[&_tbody_tr]:gap-y-1 max-sm:[&_tbody_tr]:p-3 max-sm:[&_td]:p-0 max-sm:[&_td:first-child]:basis-full max-sm:[&_td:last-child]:basis-full max-sm:[&_td:not(:first-child)]:text-muted-foreground max-sm:[&_td:nth-child(2)]:after:ml-2 max-sm:[&_td:nth-child(2)]:after:content-['·']",
        )}
      >
        {children()}
      </Table>
    );
  if (name === "thead") return <TableHeader {...props}>{children()}</TableHeader>;
  if (name === "tbody") return <TableBody {...props}>{children()}</TableBody>;
  if (name === "tr") return <TableRow {...props}>{children()}</TableRow>;
  if (name === "th")
    return (
      <TableHead {...props} className={tableCell(has)}>
        {children()}
      </TableHead>
    );
  if (name === "td")
    return (
      <TableCell {...props} className={tableCell(has)}>
        {children()}
      </TableCell>
    );
  if (has("improvements-layout"))
    return styled(
      "grid min-w-0 grid-cols-1 items-start gap-6 md:grid-cols-[minmax(16rem,2fr)_minmax(0,3fr)] [&>*]:min-w-0",
    );
  if (has("context-layout"))
    return styled(
      "grid min-w-0 grid-cols-1 items-start gap-6 md:grid-cols-[minmax(0,2fr)_minmax(16rem,1fr)] [&>*]:min-w-0",
    );
  if (has("context-record"))
    return styled(
      "flex min-w-0 flex-col gap-2 rounded-base border border-border bg-secondary-background p-3 aria-[current=true]:border-foreground",
    );
  if (has("improvement-list-pane"))
    return styled("flex min-w-0 flex-col gap-3 md:max-h-[80vh] md:overflow-y-auto md:p-1");
  if (has("segmented"))
    return styled(
      "inline-flex max-w-full flex-wrap items-center gap-1 self-start rounded-base border border-border p-1",
    );
  if (has("improvement-detail"))
    return styled(
      "@container flex min-w-0 flex-col gap-4 rounded-base border border-border bg-secondary-background p-4 [overflow-wrap:anywhere]",
    );
  if (has("improvement-head"))
    return styled(
      "-mx-4 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 pb-3 [&>h2]:min-w-0 [&>h2]:text-base",
    );
  if (has("improvement-period"))
    return styled("ml-auto font-mono text-xs whitespace-nowrap text-muted-foreground");
  if (has("improvement-fields"))
    return styled("grid min-w-0 grid-cols-1 gap-x-8 gap-y-4 @md:grid-cols-2 [&>*]:min-w-0");
  if (has("improvement-field")) return styled("flex min-w-0 flex-col gap-1");
  if (has("improvement-detail-pane", "improvement-part"))
    return styled("flex min-w-0 flex-col gap-3 [overflow-wrap:anywhere]");
  if (name === "ul" && has("improvement-rows"))
    return styled("flex min-w-0 list-none flex-col gap-2 p-0");
  if (has("improvement-row-title")) return styled("text-base font-heading");
  if (has("improvement-sources")) return styled("flex min-w-0 flex-col gap-4");
  if (has("improvement-source"))
    return styled("flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]");
  if (
    name === "ul" &&
    has(
      "improvement-evidence",
      "improvement-deliveries",
      "improvement-history",
      "improvement-candidates",
    )
  )
    return styled("flex min-w-0 list-none flex-col gap-2 p-0 [overflow-wrap:anywhere] [&>li]:py-1");
  if (name === "ol" && has("improvement-report-items"))
    return styled("flex min-w-0 list-none flex-col gap-4 p-0");
  if (has("improvement-numbers")) return styled("flex list-none flex-wrap gap-4 p-0");
  if (has("improvement-now"))
    return styled(
      "flex min-w-0 flex-col gap-2 rounded-base border border-dashed border-border bg-background p-3 [overflow-wrap:anywhere]",
    );
  if (has("status-meta")) return styled("flex min-w-0 flex-wrap items-center gap-3");
  if (has("status-actions"))
    return styled("grid grid-cols-2 gap-3 self-stretch sm:flex sm:shrink-0 sm:self-auto");
  if (has("issue-head")) return styled("space-y-3");
  if (has("issue-filters")) return styled("flex flex-wrap gap-2");
  if (name === "ul" && has("issue-list", "issue-items"))
    return styled(
      "m-0 list-none divide-y-2 divide-border rounded-base border border-border bg-secondary-background p-0 [&>li]:px-4 [&>li]:py-4",
    );
  if (name === "ul" && has("runner-rows"))
    return styled("m-0 flex list-none flex-col gap-3 p-0 [&>li]:p-0");
  if (has("runner-row-name")) return styled("flex min-w-0 flex-col gap-1 [&>b]:text-base");
  if (has("runner-row-tags"))
    return styled("flex min-w-0 flex-wrap gap-2 sm:justify-end [&>.tag]:whitespace-normal");
  if (has("runner-head")) return styled("flex min-w-0 items-start justify-between gap-3");
  if (has("runner-title")) return styled("flex min-w-0 flex-col gap-2");
  if (has("runner-block")) return styled("flex min-w-0 flex-col gap-3 border-t border-border pt-5");
  if (has("runner-block-head"))
    return styled("flex min-h-control min-w-0 flex-wrap items-center justify-between gap-3");
  if (name === "ul" && has("slot-list"))
    return styled(
      "m-0 grid min-w-0 list-none grid-cols-[auto_auto_minmax(0,1fr)] gap-x-3 gap-y-3 p-0 sm:grid-cols-[auto_auto_minmax(0,1fr)_auto]",
    );
  if (has("slot-row"))
    return styled(
      "col-span-full grid min-w-0 grid-cols-subgrid items-start gap-y-1 sm:items-center [&>.slot-facts]:col-start-3 sm:[&>.slot-facts]:col-start-auto [&>.lin-id]:justify-self-start [&>a.work-title]:col-span-2 [&>a.work-title]:min-w-0 [&>a.work-title]:break-words [&>span.muted]:col-span-2 sm:[&>span.muted]:col-span-3 [&>.slot-move]:col-span-2 [&>.slot-move]:col-start-2 sm:[&>.slot-move]:col-span-3 sm:[&>.slot-move]:col-start-2",
    );
  if (has("slot-mark"))
    return styled(
      cn(
        "h-6 w-3 rounded-base border border-border",
        has("used")
          ? has("high")
            ? "bg-state-warn"
            : "bg-accent"
          : has("held")
            ? "bg-secondary-background"
            : "border-dashed bg-secondary-background",
      ),
    );
  if (has("slot-facts")) return styled("flex items-center gap-2 text-sm");
  if (has("slot-move"))
    return styled(
      "flex min-w-0 flex-wrap items-center gap-2 [&>p]:m-0 [&>p]:min-w-0 [&>p]:break-words",
    );
  if (has("slot-note")) return styled("text-sm");
  if (has("runner-drain"))
    return styled(
      "flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-base border border-border bg-secondary-background px-4 py-3",
    );
  if (has("runner-drain-state"))
    return styled(
      "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm [&>p]:m-0 [&>p]:min-w-0 [&>p]:break-words",
    );
  if (has("runner-status"))
    return styled(
      "flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-semibold [&>span:not(.tag,:last-child)]:after:ml-3 [&>span:not(.tag,:last-child)]:after:content-['·']",
    );
  if (has("runner-meta"))
    return styled(
      "flex flex-wrap gap-x-2 text-sm leading-relaxed [&>span]:whitespace-nowrap [&>span:not(:last-child)]:after:ml-2 [&>span:not(:last-child)]:after:content-['·']",
    );
  if (has("runner-host")) return styled("flex min-w-0 flex-col gap-3");
  if (has("runner-gauges"))
    return styled(
      cn(
        "m-0 grid min-w-0 grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-4",
        has("stale") && "opacity-60 grayscale",
      ),
    );
  if (has("gauge-bar")) return styled("flex h-4 items-center");
  if (has("runner-gauge"))
    return styled(
      "grid min-w-0 content-start grid-cols-[auto_minmax(0,1fr)] grid-rows-[1.75rem] items-center gap-x-2 gap-y-1.5 [&>dd]:m-0 [&>dd:nth-child(2)]:justify-self-end [&>dd:nth-child(n+3)]:col-span-full [&>dt]:text-sm [&>dt]:leading-6 [&>dt]:font-semibold [&>dt]:whitespace-nowrap",
    );
  if (has("gauge-value"))
    return styled(
      cn(
        "font-heading tabular-nums [overflow-wrap:normal]",
        has("high") && "rounded-base border border-current/35 px-1.5 text-sm text-state-warn",
      ),
    );
  if (has("gauge")) {
    const fill = Math.min(100, Math.max(0, Number(attribs["data-fill"]) || 0));
    return (
      <span
        {...props}
        className="flex h-4 w-full overflow-hidden rounded-base border border-border bg-secondary-background"
      >
        <span
          className={cn(
            "h-full shrink-0",
            attribs["data-level"] === "high" ? "bg-state-warn" : "bg-accent",
            fill > 0 && fill < 100 && "border-r border-border",
          )}
          style={{ width: `${fill}%` }}
        />
      </span>
    );
  }
  if (name === "ul" && has("runner-skill-list"))
    return styled("m-0 flex min-w-0 list-none flex-col gap-3 p-0");
  if (has("repository-description"))
    return styled(
      "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-3 [overflow-wrap:anywhere] [&>:not(h3,button)]:col-span-full",
    );
  if (name === "ul" && has("run-setup-list", "repository-descriptions"))
    return styled("m-0 flex min-w-0 list-none flex-col divide-y-2 divide-border/15 p-0");
  if (has("runner-skill"))
    return styled(
      "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 text-sm [overflow-wrap:anywhere] [&>p]:col-span-full",
    );
  if (has("runner-agent-actions"))
    return styled("col-span-full flex min-w-0 flex-wrap items-center gap-2 pt-1");
  if (has("runner-skill-name"))
    return styled("flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-sm");
  if (has("run-setup-item"))
    return styled(
      "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1.5 py-2 text-sm [&>.mono]:text-right [&>.muted]:text-right",
    );
  if (has("run-setup-note"))
    return styled("col-span-full flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1");
  if (has("run-setup-group")) return styled("flex min-w-0 flex-col gap-1");
  if (has("runner-skill-error"))
    return styled(
      "rounded-base border border-current/35 px-2 py-1 font-mono text-xs text-state-failed",
    );
  if (has("run-setup"))
    return styled(
      "grid min-w-0 grid-cols-1 content-start gap-y-4 [overflow-wrap:anywhere] [&_h4]:text-sm [&_h4]:font-semibold [&_h4]:opacity-75",
    );
  if (has("runner-settings")) return styled("flex min-w-0 flex-col gap-5");
  if (has("runner-setting"))
    return styled(
      "grid min-w-0 grid-cols-1 items-center gap-x-6 gap-y-2 sm:grid-cols-[10rem_minmax(0,1fr)]",
    );
  if (has("issue-row", "issue-title"))
    return styled(
      "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-2 [&>.st]:mt-0.5 [&>.st]:justify-self-end [&>.issue-facts]:col-span-full",
    );
  if (has("finding-facts"))
    return styled("flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm leading-relaxed");
  if (has("finding-text")) return styled("text-base leading-relaxed [overflow-wrap:anywhere]");
  if (has("issue-facts")) return styled("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1");
  if (has("page-heading")) return styled("space-y-2");
  if (has("entity-picker")) return styled("flex w-full min-w-0 max-w-lg flex-col gap-2");
  if (has("overview-row"))
    return styled("flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3 py-4");
  if (has("overview-copy")) return styled("min-w-0 flex-1 basis-72 space-y-1 break-words");
  if (has("overview-grid"))
    return styled(
      "grid min-w-0 grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(20rem,1fr)]",
    );
  if (has("overview-column")) return styled("flex min-w-0 flex-col gap-6");
  if (has("work-row"))
    return styled(
      "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1 py-3 [&>.st]:mt-0.5 [&>.st]:justify-self-end [&>.work-facts]:col-span-full",
    );
  if (has("work-facts"))
    return styled(
      "flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-sm leading-relaxed [overflow-wrap:anywhere]",
    );
  if (has("overview-summary")) return styled("text-sm font-semibold leading-relaxed");
  if (has("split"))
    return styled(
      "grid min-w-0 grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)] [&>*]:min-w-0 [&>div:first-child]:space-y-4",
    );
  if (has("skill-name")) return styled("flex min-w-0 flex-wrap items-baseline gap-x-2");
  if (has("skill-runners")) return styled("mb-3 flex flex-col items-start gap-2");
  if (has("skill-actions")) return styled("flex flex-col items-stretch gap-2 sm:flex-row");
  if (has("skill-found")) return styled("flex min-w-0 flex-col gap-3");
  if (has("skill-pick"))
    return styled(
      "grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 text-sm [overflow-wrap:anywhere] [&>input]:mt-1",
    );
  if (has("skill-pick-copy")) return styled("flex min-w-0 flex-col gap-1");
  if (has("checkout-repo-body")) return styled("flex min-w-0 flex-col gap-4");
  if (name === "ul" && has("checkout-paths"))
    return styled("m-0 list-none divide-y-2 divide-border border-y-2 border-border p-0");
  if (has("checkout-path")) return styled("flex min-w-0 flex-col gap-3 py-3");
  if (has("checkout-path-row"))
    return styled(
      "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 md:grid-cols-[minmax(0,1fr)_16rem_auto] max-md:[&>[data-slot=native-select-wrapper]]:col-span-full max-md:[&>[data-slot=native-select-wrapper]]:row-start-2",
    );
  if (has("checkout-path-name")) return styled("flex min-w-0 flex-wrap items-center gap-2");
  if (has("checkout-path-text")) return styled("font-mono text-sm [overflow-wrap:anywhere]");
  if (has("checkout-note"))
    return styled(
      cn(
        "space-y-1 rounded-base border border-border p-3 text-sm leading-relaxed [overflow-wrap:anywhere]",
        has("warn") ? "border-current/35 text-state-awaiting" : "bg-background",
      ),
    );
  if (has("checkout-add")) return styled("flex min-w-0 flex-col gap-2");
  if (has("checkout-add-row"))
    return styled("grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_auto]");
  if (has("checkout-error", "review-file-error", "time-limit-error"))
    return styled(
      "rounded-base border border-current/35 px-3 py-2 text-sm leading-relaxed text-state-failed",
    );
  if (has("acct-page"))
    return styled("flex min-w-0 max-w-5xl flex-col items-start gap-6 [&>*]:w-full");
  if (has("acct-add")) return styled("flex min-w-0 flex-col items-start gap-3");
  if (has("acct-group")) return styled("flex min-w-0 flex-col gap-2 [&>h2]:text-lg");
  if (name === "ol" && has("acct-list"))
    return styled(
      "m-0 flex min-w-0 list-none flex-col divide-y-2 divide-border border-y-2 border-border p-0",
    );
  if (has("acct-item")) return styled("flex min-w-0 flex-col gap-3 py-3");
  if (has("acct-row"))
    return styled(
      "grid min-w-0 grid-cols-[1.75rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 md:grid-cols-[1.75rem_12rem_minmax(0,1fr)_8.5rem_12rem] md:items-center [&>.pill]:justify-self-end md:[&>.pill]:justify-self-start",
    );
  if (has("acct-detail"))
    return styled(
      "flex min-w-0 flex-col items-start gap-2 max-md:col-span-2 max-md:col-start-2 max-md:row-start-2 [&>.acct-usage]:w-full",
    );
  if (has("acct-title"))
    return styled(
      "flex min-w-0 flex-col gap-1 [&>strong]:text-base [&>strong]:leading-tight max-md:[&>[data-account-role]]:sr-only",
    );
  if (has("acct-usage")) return styled("flex min-w-0 flex-col gap-2");
  if (has("meter-row"))
    return styled(
      "grid min-w-0 grid-cols-[4.5rem_minmax(0,1fr)_minmax(2.75rem,max-content)] items-center gap-x-3 gap-y-0.5 text-sm",
    );
  if (has("meter-name")) return styled("font-medium");
  if (has("meter-value")) return styled("max-w-28 text-right font-mono text-xs tabular-nums");
  if (has("meter-reset")) return styled("col-start-2 col-span-2 text-xs text-muted-foreground");
  if (name === "progress")
    return styled(
      cn(
        "block h-2 w-full appearance-none overflow-hidden rounded-full border-0 bg-accent [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-accent [&::-webkit-progress-value]:rounded-full [&::-moz-progress-bar]:rounded-full",
        has("full")
          ? "[&::-webkit-progress-value]:bg-state-failed [&::-moz-progress-bar]:bg-state-failed"
          : has("high")
            ? "[&::-webkit-progress-value]:bg-state-warn [&::-moz-progress-bar]:bg-state-warn"
            : "[&::-webkit-progress-value]:bg-foreground [&::-moz-progress-bar]:bg-foreground",
      ),
    );
  if (has("failed-tests")) return styled("flex min-w-0 flex-col gap-1 [overflow-wrap:normal]");
  if (has("failed-test", "failed-tests-more"))
    return styled("min-w-0 border-t border-border pt-2 [&[open]>pre]:mt-2");
  if (name === "summary" && node.parent instanceof Element && node.parent.name === "details") {
    const parent = (node.parent.attribs.class ?? "").split(/\s+/);
    if (parent.includes("failed-test"))
      return styled("flex min-w-0 cursor-pointer flex-col gap-1 pb-2 text-sm");
    if (parent.includes("failed-tests-more"))
      return styled("cursor-pointer pb-2 text-sm font-bold underline-offset-4 hover:underline");
  }
  if (has("failed-test-head"))
    return styled("flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 break-all");
  if (has("failed-test-line")) return styled("min-w-0 truncate text-sm text-muted-foreground");
  if (has("acct-token")) return styled("flex min-w-0 flex-col gap-3 text-sm");
  if (has("acct-token-form"))
    return styled(
      "grid min-w-0 grid-cols-1 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto] [&>button]:justify-self-start",
    );
  if (has("acct-panel"))
    return styled("flex min-w-0 flex-col gap-3 rounded-base bg-background p-3 md:ml-10");
  if (has("acct-actions")) return styled("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2");
  if (has("acct-extra"))
    return styled("flex items-center gap-2 text-sm font-normal text-muted-foreground");
  if (has("acct-move"))
    return styled(
      "flex items-center gap-1 max-md:col-span-2 max-md:col-start-2 max-md:row-start-3 [&>.btn:first-child]:mr-1 [&>.btn:first-child]:min-w-24",
    );
  if (has("acct-confirm"))
    return styled(
      "flex min-w-0 flex-col gap-3 rounded-base border border-current/35 p-3 text-sm text-state-failed [&_button]:text-foreground",
    );
  if (has("acct-add-form"))
    return styled(
      "grid min-w-0 grid-cols-1 items-end gap-3 sm:grid-cols-[12rem_12rem_minmax(0,1fr)_auto] [&>button]:justify-self-start",
    );
  if (has("settings-load"))
    return styled(
      "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-sm text-state-failed [&>button]:text-foreground",
    );
  if (has("settings-account")) return styled("flex min-w-0 flex-col items-start gap-4");
  if (has("settings-section")) return styled(SETTINGS_SECTION_LAYOUT);
  if (has("overview-section"))
    return styled(
      "flex min-w-0 flex-col gap-4 rounded-base border border-border bg-secondary-background p-4 sm:p-6",
    );
  if (has("kv")) return styled("grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3 break-words");
  if (has("board", "dependency-levels"))
    return styled(
      "grid min-w-0 grid-cols-1 gap-4 @min-[32rem]:grid-cols-2 @min-[48rem]:grid-cols-3 [&>*]:min-w-0",
    );
  if (has("settings-controls"))
    return styled(
      "grid min-w-0 grid-cols-1 items-end gap-4 sm:grid-cols-2 xl:grid-cols-3 [&>*]:min-w-0 [&>button]:justify-self-start",
    );
  if (has("settings-field"))
    return styled(
      node.children.some(numberInput)
        ? "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2"
        : "flex min-w-0 flex-col gap-2",
    );
  if (name === "dialog")
    return styled(
      "m-auto w-full max-w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-base border border-border bg-background p-0 text-foreground outline-none backdrop:bg-overlay sm:max-w-lg",
    );
  if (has("dialog-body")) return styled("flex min-w-0 flex-col gap-4 p-6 [overflow-wrap:anywhere]");
  if (name === "details")
    return styled(
      inRow(node)
        ? "flex flex-col items-start gap-3 self-start [&:not([open])]:gap-0"
        : "my-2 space-y-4",
    );
  if (has("card", "q", "runner-section", "login-panel"))
    return (
      <Card
        {...props}
        className={cn(
          attribs.class,
          "min-w-0 bg-secondary-background p-4 sm:p-6",
          has("selected") && "outline-2 outline-offset-2 outline-ring",
        )}
      >
        {children()}
      </Card>
    );
  if (name === "label")
    return styled(
      has("field", "settings-field")
        ? "flex min-w-0 flex-col gap-2 text-sm font-semibold"
        : "flex flex-wrap items-center gap-2 text-sm font-semibold",
    );
  if (has("ws")) return styled("hidden space-y-1 text-sm md:block");
  if (has("primary-navigation", "work-navigation"))
    return styled("flex flex-wrap items-start gap-3 py-2 md:flex-col");
  if (has("sp")) return styled("grow");
  if (has("it") && has("row"))
    return styled(
      "grid grid-cols-[6rem_minmax(0,1fr)] items-baseline gap-x-3 py-1 [&>:nth-child(2)]:min-w-0",
    );
  if (has("ln"))
    return styled(
      "grid grid-cols-[auto_auto_minmax(0,1fr)] items-baseline gap-x-3 [&>:nth-child(3)]:min-w-0",
    );
  if (has("qh"))
    return styled(
      "grid grid-cols-1 items-center gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto] [&>.title]:col-span-full [&>.claim]:min-w-0 [&_a]:whitespace-nowrap",
    );
  if (has("claim")) return styled("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1");
  if (has("opts")) return styled("flex min-w-0 flex-col gap-1");
  if (has("opt"))
    return styled("grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 py-1");
  if (has("settings-roles")) return styled("flex min-w-0 flex-col gap-6");
  if (
    has(
      "row",
      "between",
      "tabs",
      "brand",
      "meta",
      "dialog-actions",
      "settings-actions",
      "agent",
      "phs",
      "legend",
      "artifact",
      "settings-inherit",
    )
  )
    return styled(
      has("between")
        ? "flex min-w-0 flex-wrap items-center justify-between gap-3"
        : "flex min-w-0 flex-wrap items-center gap-3",
    );
  if (
    name === "form" ||
    name === "fieldset" ||
    has(
      "col",
      "settings-profile",
      "settings-project",
      "settings-fields",
      "settings-add",
      "stream",
      "check-detail",
      "phase",
      "steps",
      "qb",
    )
  )
    return styled("flex min-w-0 flex-col gap-4");
  if (name === "ul" && has("overview-work"))
    return styled("m-0 list-none divide-y-2 divide-border p-0");
  if (name === "li" || has("it", "act", "qe")) return styled("py-3");
  if (has("err-bar"))
    return styled(
      "flex flex-wrap items-center gap-2 rounded-base border border-border bg-secondary-background p-3 text-sm leading-relaxed",
    );
  if (has("empty", "decision", "ctx", "settings-message"))
    return styled(
      "rounded-base border border-border bg-secondary-background p-4 text-sm leading-relaxed break-words",
    );
  if (name === "p" || name === "small" || has("dim", "muted", "sub", "k", "clock", "foot", "mono"))
    return styled(has("mono") ? "font-mono text-xs" : "text-sm leading-relaxed");
  if (name === "summary")
    return styled("cursor-pointer text-sm font-bold underline-offset-4 hover:underline");
  return createElement(name, props, children());
}

function stateColor(has: (...names: string[]) => boolean): string {
  if (has("running", "now")) return "text-state-running";
  if (has("verifying")) return "text-state-verifying";
  if (has("awaiting_input", "paused", "warn")) return "text-state-awaiting";
  if (has("err", "bad", "failed", "exhausted", "needs_human", "rejected", "blocked"))
    return "text-state-failed";
  if (has("merge_queue", "merged", "completed", "accepted", "passed", "done", "ok"))
    return "text-state-ok";
  if (has("recovering")) return "text-state-recovering";
  return "text-muted-foreground";
}

function tableCell(has: (...names: string[]) => boolean): string | undefined {
  return (
    cn(
      has("hide-phone") && "hidden sm:table-cell",
      has("run-cell") && "px-2 py-3 sm:p-4",
      has("skill-cell") &&
        "skill-cell min-w-0 space-y-1 px-3 py-3 align-top [overflow-wrap:anywhere] sm:p-4",
      has("skill-state") && "skill-state w-px px-3 py-3 align-top [overflow-wrap:normal] sm:p-4",
      has("retro-state") && "retro-state w-px whitespace-nowrap [&_*]:[overflow-wrap:normal]",
    ) || undefined
  );
}

function numberInput(node: unknown): boolean {
  return node instanceof Element && node.name === "input" && node.attribs.type === "number";
}

function inSettingsField(node: Element): boolean {
  return (
    node.parent instanceof Element &&
    (node.parent.attribs.class ?? "").split(/\s+/).includes("settings-field")
  );
}

function inRow(node: Element): boolean {
  const parent = node.parent instanceof Element ? node.parent : null;
  const host = node.name === "summary" && parent?.name === "details" ? parent.parent : parent;
  return host instanceof Element && (host.attribs.class ?? "").split(/\s+/).includes("row");
}

const options: HTMLReactParserOptions = { replace };

const designOptions: HTMLReactParserOptions = {
  replace(node) {
    if (!(node instanceof Element)) return;
    if (node.attribs.class === "ds-markup-slot")
      return <>{domToReact(node.children as DOMNode[], options)}</>;
    if (node.attribs.class === "ds-filter-field") {
      const input = node.children.find(
        (child) => child instanceof Element && child.name === "input",
      );
      if (input instanceof Element)
        return (
          <FilterField
            {...attributesToProps(input.attribs)}
            label={input.attribs["aria-label"]}
            ref={focusFilterOnSlash}
          />
        );
    }
  },
};
