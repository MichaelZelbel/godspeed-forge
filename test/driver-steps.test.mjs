// The driver's general steps: trust, and the fixed rules the factory answers its own questions by, plus what every
// kept step exports. Each file in driver/test/steps marks its own cases; they run one after the other here so the
// markers never mix.
// test cases: 25
for (const f of ["test-trust", "test-steps-engine", "test-question-rules", "test-workspace-cleanup"]) {
  await import(`../driver/test/steps/${f}.mjs`);
}
