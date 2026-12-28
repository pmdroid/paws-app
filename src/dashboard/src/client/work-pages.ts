import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import type { LucideIcon } from "lucide-react";
import { buttonVariants } from "./ui/button";
import { esc } from "./format";

export function icon(component: LucideIcon) {
  return renderToStaticMarkup(
    createElement(component, { "aria-hidden": true, size: 16, strokeWidth: 1.7 }),
  );
}

export const actionStyle = (variant: "default" | "outline" | "ghost" = "default") =>
  `data-slot="button" class="${buttonVariants({ variant })}"`;

export const pageOwner = (owner: string) => `<p class="page-owner">${esc(owner)}</p>`;

export function heading(title: string, subtitle: string, actions: string, owner = "") {
  return `<div class="extra-heading"><div>${owner && pageOwner(owner)}<h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div><div class="extra-buttons">${actions}</div></div>`;
}

export function workToolbar(tabs: string, controls: string) {
  return `<div class="ov-top"><div class="line ov-tabs">${tabs}</div><div class="line wp-tools">${controls}</div></div>`;
}
