import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";

const text = z.string();
const place = z.object({ id: text, name: text });
const revision = z.number().int().nonnegative();
const refusals = { 401: errorBody, 403: errorBody, 405: errorBody, 503: errorBody };

export const newIssuePlaceContracts = {
  read: route({
    method: "GET",
    path: "/api/settings/new-issue-place",
    summary: "List the places for new issues in one tracker",
    responses: {
      200: z
        .object({
          source: text,
          label: text,
          connection: text,
          revision,
          chosen: place.nullable(),
          /* Why: There is one choice for the workspace, so this names the other tracker that has it. */
          elsewhere: text.nullable(),
          places: place.array(),
        })
        .nullable(),
      ...refusals,
    },
  }),
  save: route({
    method: "PUT",
    path: "/api/settings/new-issue-place",
    summary: "Choose the place for new issues",
    request: z.strictObject({
      source: text.min(1).max(128),
      connection: text.max(2048),
      placeId: text.min(1).max(512).nullable(),
      expectedRevision: revision,
    }),
    responses: {
      200: z.object({ revision }),
      400: errorBody,
      409: errorBody,
      ...refusals,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(newIssuePlaceContracts);
