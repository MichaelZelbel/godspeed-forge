// test cases: 1
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { testCase } from "./cases.mjs";

testCase("the required Linux suite exercises sign-in recovery with a privileged writer");
if (process.env.GITHUB_ACTIONS === "true" && process.platform === "linux") {
  const env = { ...process.env, FORGE_REQUIRE_PRIVILEGED_LOGIN_TESTS: "1" };
  const args = ["--test", "--test-name-pattern=restore replaced|stop cleanup|restoration failure",
    ...["onduty", "deadman", "housekeeping", "driver"].map(name => fileURLToPath(new URL(`../driver/test/test-${name}.mjs`, import.meta.url)))];
  const offline = ["PATH", "NODE_OPTIONS", "GIT_ALLOW_PROTOCOL", "FORGE_TEST_NETWORK_LOG", "FORGE_TEST_REAL_GIT", "FORGE_REQUIRE_PRIVILEGED_LOGIN_TESTS"];
  const exports = offline.filter(key => key in env).map(key => `${key}=${env[key]}`);
  if (process.getuid() === 0) execFileSync(process.execPath, args, { env, stdio: "inherit", timeout: 60000 });
  else execFileSync("sudo", ["-n", "env", ...exports, process.execPath, ...args], { stdio: "inherit", timeout: 60000 });
}
