// The factory driver's own tests (driver/test): every file runs here, one case after the other, so the markers
// never mix. Each file's cases are collected by driver/test/harness.mjs.
// test cases: 53
import { testCase } from "./cases.mjs";

const files = [
  "test-checkouts",
  "test-driver",
  "test-install-driver",
  "test-install",
  "test-settings",
  "test-shipped",
  "test-steps"
];
for (const f of files) {
  const url = new URL(`../driver/test/${f}.mjs`, import.meta.url).href;
  globalThis.__forgeCases = [];
  await import(url);
  const cases = globalThis.__forgeCases;
  globalThis.__forgeCases = null;
  for (const c of cases) { testCase(`${f}: ${c.name}`); await c.body({}); }
}
