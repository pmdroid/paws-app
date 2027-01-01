import {
  Bell,
  Book,
  ChartColumn,
  Check,
  Clock,
  Flag,
  Inbox,
  List,
  Search,
  Shield,
  StickyNote,
  Tag,
  type LucideIcon,
} from "lucide-react";
import { journalCaught } from "../journal";
import { PLUGIN_PAGES_PATH, type PluginPageLink, type PluginPagesResponse } from "../plugin-pages";

export const PLUGIN_PAGE_ICONS: Record<PluginPageLink["icon"], LucideIcon> = {
  ...{ bell: Bell, book: Book, chart: ChartColumn, check: Check, clock: Clock, flag: Flag },
  ...{ inbox: Inbox, list: List, note: StickyNote, search: Search, shield: Shield, tag: Tag },
};

let links: readonly PluginPageLink[] = [];
const listeners = new Set<() => void>();

export const pluginPageLinks = () => links;
export const pluginPageTitle = (plugin: string) =>
  links.find((link) => link.plugin === plugin)?.title ?? "Plugin page";

export function subscribePluginPages(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function keep(next: readonly PluginPageLink[]): void {
  if (JSON.stringify(next) === JSON.stringify(links)) return;
  links = next;
  for (const listener of listeners) listener();
}

export async function loadPluginPages(signedIn: boolean, signal: AbortSignal): Promise<void> {
  if (!signedIn) return keep([]);
  try {
    const response = await fetch(PLUGIN_PAGES_PATH, { cache: "no-store", signal });
    if (!response.ok) return;
    const { pages } = (await response.json()) as PluginPagesResponse;
    if (!signal.aborted) keep(pages);
  } catch (error) {
    if (!signal.aborted) journalCaught(error, "plugin-page-links.loadPluginPages", null);
  }
}
