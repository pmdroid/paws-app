import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [{ name: "notebooks", path: "/notebooks", api }] satisfies Screen[];
