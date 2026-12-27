import { createLinearSource, type LinearSourceOptions } from "./linear/source";

export default function plugin(_host: unknown, options: LinearSourceOptions = {}) {
  return createLinearSource(options);
}
