import type { BoundTools } from "../tool-registry";
import type { SlackToolProvider, SlackToolRun, SlackTools } from "./tools";

export function slackConnectionTools(
  bind: (run: SlackToolRun) => Promise<BoundTools | null>,
): SlackToolProvider {
  return async (run) => {
    const bound = await bind(run);
    if (!bound?.definitions.length) return null;
    return {
      definitions: bound.definitions as SlackTools["definitions"],
      call: (name, args) => bound.call(name, args),
    };
  };
}
