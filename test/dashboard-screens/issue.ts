import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [{ name: "issue", path: "/issues/ENG-101", api }] satisfies Screen[];
