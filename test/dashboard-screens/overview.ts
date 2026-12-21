import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [{ name: "overview", path: "/", api }] satisfies Screen[];
