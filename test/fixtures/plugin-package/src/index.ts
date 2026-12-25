import { createFakeIssueSource } from "../../../../src/plugins";

export default function plugin(host: { apiVersion: 1 }) {
  const source = createFakeIssueSource();
  return Object.assign(source, {
    label: "Sample tracker",
    definition: {
      ...source.definition,
      name: "sample-tracker",
      apiVersion: host.apiVersion,
      implementationVersion: "1.2.0",
    },
  });
}
