import { extension, PLUGIN_API_VERSION } from "../../../src/plugins/api";
import { version } from "../package.json";
import { answerRequest } from "./handler";

const plugin = extension({
  definition: {
    kind: "extension",
    name: "mcp-access",
    apiVersion: PLUGIN_API_VERSION,
    implementationVersion: version,
    needs: ["requests"],
  },
  requests: ({ member }, request) => answerRequest(member, request),
});

export default () => plugin;
