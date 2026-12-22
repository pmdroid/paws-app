import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [{ name: "evidence", path: "/evidence", api }] satisfies Screen[];
