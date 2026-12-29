import type { z } from "zod";
import type { packageContracts } from "../src/plugin-packages";
import type { pluginContracts } from "../src/settings";
import type { PluginActionResult } from "../src/plugins";
import type { PluginListing } from "../src/dashboard/src/client/plugin-packages";
import type { SavedValues } from "../src/dashboard/src/client/plugin-own-values";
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
export type Responses = [
  Fits<PluginListing, PackageBody<"list">>,
  Fits<{ preview: Preview } | Installed, PackageBody<"install">>,
  Fits<Saved, PackageBody<"provider"> | Body<"remove">>,
  Fits<Removed, PackageBody<"remove">>,
  Fits<{ result: PluginActionResult }, Body<"actions">>,
  Fits<SavedValues, Body<"values">>,
  Fits<Saved | Checked, Body<"bind">>,
  Fits<(Saved & { revision: number }) | Switched, Body<"save">>,
];
