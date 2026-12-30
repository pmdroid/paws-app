import { z } from "zod";
import { WORK_ITEM_FILE_SOURCES } from "../db";
import { route, errorBody, type RouteContract } from "../http-contract";
import { WORK_FILES_API_PATH as path } from "./publisher";

const text = z.string();
const files = z.array(
  z.object({
    id: text,
    filename: text,
    mediaType: text,
    sizeBytes: z.number(),
    source: z.enum(WORK_ITEM_FILE_SOURCES),
    addedByName: text.nullable(),
    createdAt: z.number(),
    url: text,
  }),
);
const listing = z.object({
  itemId: text,
  canAdd: z.boolean(),
  reason: text.nullable(),
  inputs: files,
  outputs: files,
  limits: z.object({
    maxFileBytes: z.number(),
    maxFiles: z.number(),
    maxBytes: z.number(),
    types: text,
  }),
});
export const workFileContracts = {
  list: route({
    method: "GET",
    path,
    summary: "List work files",
    responses: { 200: listing, 401: errorBody, 404: errorBody },
  }),
  add: route({
    method: "POST",
    path,
    summary: "Upload work files as a multipart form",
    responses: {
      201: listing,
      400: errorBody,
      401: errorBody,
      403: errorBody,
      404: errorBody,
      413: errorBody,
      429: errorBody,
      503: errorBody,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(workFileContracts);
