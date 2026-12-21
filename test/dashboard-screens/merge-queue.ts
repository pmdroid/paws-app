import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [{ name: "merge-queue", path: "/merge-queue", api }] satisfies Screen[];
