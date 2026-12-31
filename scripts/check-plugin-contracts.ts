import type { z } from "zod";
import type { packageContracts } from "../src/plugin-packages";
import type { pluginContracts } from "../src/settings";
import type { PluginActionResult } from "../src/plugins";
import type { PluginListing } from "../src/dashboard/src/client/plugin-packages";
import type { SavedValues } from "../src/dashboard/src/client/plugin-own-values";
import type { PluginSettingsListing } from "../src/dashboard/src/client/plugin-list";
import type { PluginHealthList } from "../src/dashboard/src/client/plugin-state";
import type { AuditEntry } from "../src/dashboard/src/client/workspace-audit";
import type { SecretSlot } from "../src/dashboard/src/client/plugin-secrets";
import type { DefaultProvider } from "../src/dashboard/src/client/agent-provider";
import type { PluginAction, PluginStatus } from "../src/dashboard/src/client/plugin-actions";
import type { createExtensions } from "../src/extensions";

type Packages = typeof packageContracts;
type Settings = typeof pluginContracts;
type PackageBody<K extends keyof Packages> = z.infer<Packages[K]["responses"][200]>;
type Body<K extends keyof Settings> = z.infer<Settings[K]["responses"][200]>;
type Fits<View, Response extends View> = Response;
type Saved = { saved: true };
type Checked = Omit<Extract<PluginActionResult, { kind: "status" }>, "kind">;
type Switched = { status: 200; revision: number; off: string[] };
type Preview = Omit<PluginListing["available"][number], "source"> & {
  needs: string[];
  version: string;
};
type Installed = { installed: { package: string; version: string }; unchanged?: boolean };
type Removed = { removed: true; stops: "now" | "after_work" | "at_restart" };
type Access = Awaited<ReturnType<ReturnType<typeof createExtensions>["inspectRepository"]>>;
type AdminEntry = Extract<Body<"list">, { switches: object }>["entries"][number];
type Details = {
  bindings: SecretSlot[];
  defaultProvider?: DefaultProvider;
  actions?: PluginAction[];
  status?: PluginStatus;
};
export type Responses = [
  Fits<
    | PluginSettingsListing
    | { health: PluginHealthList }
    | { log: AuditEntry[] }
    | { access: Access },
    Body<"list">
  >,
  Fits<Details, AdminEntry>,
  Fits<PluginListing, PackageBody<"list">>,
  Fits<{ preview: Preview } | Installed, PackageBody<"install">>,
  Fits<Saved, PackageBody<"provider"> | Body<"remove">>,
  Fits<Removed, PackageBody<"remove">>,
  Fits<{ result: PluginActionResult }, Body<"actions">>,
  Fits<SavedValues, Body<"values">>,
  Fits<Saved | Checked, Body<"bind">>,
  Fits<Saved | (Saved & { revision: number }) | Switched, Body<"save">>,
];
