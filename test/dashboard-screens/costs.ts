import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [{ name: "costs", path: "/costs", api }] satisfies Screen[];
