import { z } from "zod";
import { extension, PLUGIN_API_VERSION, Report, trigger } from "../../../src/plugins/api";
import { signedAt, ticketOf } from "./message";
import { needs, newest, startNewest } from "./newest";
import { settings } from "./settings";

export default () =>
  extension({
    definition: {
      kind: "extension",
      name: "pylon",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.1.0",
      needs,
      hosts: ["app.usepylon.com"],
      settings,
    },
    data: [newest],
    workflows: {
      triggers: {
        ticket: trigger({
          title: "A ticket from Pylon",
          gives: Report,
          settings: z.strictObject({
            route: z.string().min(1).max(100).meta({
              title: "Route",
              description: "The name that the trigger in Pylon sends.",
            }),
          }),
        }),
      },
    },
    request: async (paws, message) => {
      const key = await paws.secret("signing-key");
      const sentAt = key ? signedAt(message, key) : null;
      if (sentAt === null) return { verified: false };
      const ticket = ticketOf(message.body);
      if (!ticket) return { verified: true };
      if ("problem" in ticket) return { verified: true, refused: ticket.problem };
      const runs = await startNewest(paws, ticket, sentAt);
      return runs.length
        ? { verified: true }
        : { verified: true, refused: `No workflow takes the route "${ticket.route}".` };
    },
  });
