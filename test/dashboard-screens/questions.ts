import { statusApi, type Screen } from "./screen";

const api = statusApi();

export default [
  { name: "questions", path: "/questions", api },
  { name: "question", path: "/questions/Q-41", api },
] satisfies Screen[];
