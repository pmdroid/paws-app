import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import type { LucideIcon } from "lucide-react";

const icons = new Map<LucideIcon, string>();
export function issueIcon(icon: LucideIcon): string {
  const cached = icons.get(icon);
  if (cached) return cached;
  const svg = renderToStaticMarkup(
    createElement(icon, { size: 15, strokeWidth: 1.65, "aria-hidden": true }),
  );
  icons.set(icon, svg);
  return svg;
}
