import { spawn } from "node:child_process";

const timeoutMs = 180_000;
const perTestTimeoutMs = 10_000;

const child = spawn(
  process.execPath,
  [
    "--import",
    "tsx",
    "--test",
    `--test-timeout=${perTestTimeoutMs}`,
    "--test-force-exit",
    "test/*.test.ts",
  ],
  { stdio: "inherit" },
);

let timedOut = false;
const overallTimeout = setTimeout(() => {
  timedOut = true;
  console.error(`Test suite exceeded ${timeoutMs / 1000} seconds.`);
  child.kill("SIGTERM");

  setTimeout(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  }, 5_000).unref();
}, timeoutMs);

child.on("error", (error) => {
  clearTimeout(overallTimeout);
  console.error(error);
  process.exitCode = 1;
});

child.on("close", (code, signal) => {
  clearTimeout(overallTimeout);
  if (timedOut) {
    process.exitCode = 124;
  } else if (code !== null) {
    process.exitCode = code;
  } else {
    process.exitCode = signal ? 1 : 0;
  }
});
