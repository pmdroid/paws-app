import { createElement, type ComponentProps } from "react";
import type { ItemState } from "../../contract";

const status = {
  queued: ["queued", "Queued"],
  planning: ["running", "Planning"],
  running: ["running", "Running"],
  awaiting_input: ["awaiting", "Needs input"],
  verifying: ["verifying", "Closeout"],
  merge_queue: ["merge", "Merge queue"],
  merged: ["merged", "Merged"],
  completed: ["merged", "Completed"],
  stopped: ["stopped", "Stopped"],
  needs_human: ["human", "Needs a person"],
} as const satisfies Record<ItemState, readonly [string, string]>;

const circle = (r: number, props: Record<string, string | number> = {}) =>
  createElement("circle", { cx: 7, cy: 7, r, ...props });
const path = (d: string, props: Record<string, string> = {}) =>
  createElement("path", { d, ...props });
const ring = circle(5.2);
const half = path("M7 3.6a3.4 3.4 0 010 6.8z", { fill: "currentColor", stroke: "none" });
const filled = circle(6, { fill: "currentColor", stroke: "none" });

const shapes = {
  queued: [circle(5.2, { strokeDasharray: "2.2 2.2" })],
  running: [ring, half],
  verifying: [ring, circle(3.4, { fill: "currentColor", stroke: "none", opacity: ".35" }), half],
  awaiting: [ring, circle(1.8, { fill: "currentColor", stroke: "none" })],
  merge: [ring, path("M4.8 7h4.4M7.6 5.2 9.4 7l-1.8 1.8")],
  merged: [filled, path("m4.4 7.2 1.9 1.9 3.3-3.8", { stroke: "var(--g0)" })],
  human: [filled, path("m5 5 4 4m0-4-4 4", { stroke: "var(--g0)" })],
  stopped: [ring, path("m4.6 9.4 4.8-4.8")],
};

export function StatusGlyph({
  state,
  glyphOnly = false,
}: {
  state: ItemState;
  glyphOnly?: boolean;
}) {
  const [shape, label] = status[state];
  const glyph = createElement(
    "svg",
    {
      className: `ds-glyph ds-glyph-${shape}`,
      viewBox: "0 0 14 14",
      width: 14,
      height: 14,
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      role: glyphOnly ? "img" : undefined,
      "aria-label": glyphOnly ? label : undefined,
      "aria-hidden": glyphOnly ? undefined : true,
    },
    ...shapes[shape],
  );
  return glyphOnly ? glyph : createElement("span", { className: "ds-status" }, glyph, label);
}

export function GridRow({
  selected,
  columnHead,
  className = "",
  ...props
}: ComponentProps<"div"> & {
  selected?: boolean;
  columnHead?: boolean;
}) {
  return createElement("div", {
    ...props,
    className: `ds-row ${columnHead ? "ds-column-head " : ""}${className}`,
    "data-selected": selected || undefined,
  });
}
