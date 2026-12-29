import type { RouteContract } from "../../src/http-contract";

export type Surface = "spa" | "settings" | "html" | "http";

export type Disposition = "canonical" | "alias" | "preserved" | "delegated" | "removed";

export interface RouteEntry {
  surface: Surface;
  method: string;
  pattern: string;
  contract?: RouteContract;
  disposition: Disposition;
  owner: string;
  view?: string;
  via?: string | null;
  sample?: string;
  anonymous?: number;
  publicReason?: string;
  unprobed?: string;
  member?: number;
}

export const spa = (
  pattern: string,
  view: string,
  disposition: Disposition,
  owner: string,
): RouteEntry => ({ surface: "spa", method: "GET", pattern, view, disposition, owner });

export const api = (
  method: string,
  pattern: string,
  disposition: Disposition,
  owner: string,
  extra: Partial<RouteEntry> = {},
): RouteEntry => ({ surface: "http", method, pattern, disposition, owner, ...extra });

export const settingsPage = (
  area: "settings" | "workspace",
  id: string,
  disposition: Disposition,
  owner: string,
): RouteEntry => ({
  surface: "settings",
  method: "GET",
  pattern: `/${area}/${id}`,
  view: area,
  disposition,
  owner,
});
