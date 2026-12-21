import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [{ name: "findings", path: "/findings", api }] satisfies Screen[];
