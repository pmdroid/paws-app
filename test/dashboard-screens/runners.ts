import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [{ name: "runners", path: "/runners", api }] satisfies Screen[];
