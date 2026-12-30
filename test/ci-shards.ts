export const CI_TEST_SHARDS: readonly string[] = [
  ...Array.from({ length: 10 }, (_, i) => `test (${i + 1}/10)`),
  ...Array.from({ length: 3 }, (_, i) => `test (postgres ${i + 1}/3)`),
];
