import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [{ name: "issues", path: "/issues", api }] satisfies Screen[];
