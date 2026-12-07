import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsumerSmokeContext, failureReport, withHarnessCleanup } from "../scripts/consumer-smoke-context.ts";

const roots: string[] = [];
const path = process.env["PATH"];
afterEach(() => {
  process.env["PATH"] = path;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("a failed smoke child reports its command, exit code, stdout and stderr in the thrown error", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cataly-smoke-failure-")));
  roots.push(root);
  // The context links the Rust toolchain on supported hosts; stubs keep this test independent of a local install.
  const stubs = join(root, "stubs");
  mkdirSync(stubs);
  for (const name of ["cargo", "rustc"]) {
    writeFileSync(join(stubs, name), "#!/bin/sh\n");
    chmodSync(join(stubs, name), 0o755);
  }
  process.env["PATH"] = `${stubs}:${path}`;
  const { run, out } = createConsumerSmokeContext(join(root, "out"), "/usr/bin/tar");
  const argv = ["/bin/sh", "-c", 'echo "progress line"; echo "boom: socket busy" >&2; exit 2', "arg with space"];

  const error = await run("fake-harness-up", argv).then(
    () => undefined,
    (e: unknown) => e as Error,
  );

  expect(error?.message).toContain("fake-harness-up failed (code=2)");
  expect(error?.message).toContain('"/bin/sh" "-c"');
  expect(error?.message).toContain('"arg with space"');
  expect(error?.message).toMatch(/--- stdout ---\nprogress line\n/);
  expect(error?.message).toMatch(/--- stderr ---\nboom: socket busy\n/);
  const log = JSON.parse(readFileSync(join(out, "logs", "1-fake-harness-up.json"), "utf8"));
  expect(log).toMatchObject({ code: 2, stderr: "boom: socket busy\n" });
});

test("a huge stream is cut to its tail so the final error stays in the report", () => {
  const stderr = `${"x".repeat(200_000)}\nFINAL ERROR`;
  const report = failureReport(
    "big",
    { argv: ["a"], cwd: "/", code: 1, signal: "SIGKILL", stdout: "", stderr },
    "/log",
  );
  expect(report).toContain("big failed (code=1 signal=SIGKILL)");
  expect(report).toContain("earlier bytes omitted");
  expect(report).toContain("FINAL ERROR");
  expect(report.length).toBeLessThan(80_000);
});

test.each([
  ["a 4-byte character whose UTF-16 pair straddles the cut", `x${"😀".repeat(40_000)}`],
  ["a 3-byte character whose bytes straddle the cut", "€".repeat(30_000)],
])("the cut never splits %s", (_name, stderr) => {
  const report = failureReport("big", { argv: ["a"], cwd: "/", code: 1, signal: null, stdout: "", stderr }, "/log");
  const shown = report.split("--- stderr ---\n")[1]!.split("\n--- end ---")[0]!.split("\n").slice(1).join("\n");
  expect(report).not.toContain("\uFFFD");
  expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(64 * 1024);
  expect(Buffer.byteLength(shown)).toBeGreaterThan(64 * 1024 - 4);
});

test("when harness up and stop both fail, the up error is thrown and the stop error is logged", async () => {
  const logged: string[] = [];
  const error = await withHarnessCleanup(
    () => Promise.reject(new Error("fresh-harness-up failed (2)")),
    () => Promise.reject(new Error("fresh-harness-stop failed (2)")),
    (message) => logged.push(message),
  ).then(
    () => undefined,
    (e: unknown) => e as Error,
  );

  expect(error?.message).toBe("fresh-harness-up failed (2)");
  expect(logged).toEqual(["harness stop also failed: fresh-harness-stop failed (2)"]);
});

test("a stop failure after a successful harness step still fails the run", async () => {
  const error = await withHarnessCleanup(
    () => Promise.resolve(),
    () => Promise.reject(new Error("fresh-harness-stop failed (2)")),
    () => {},
  ).then(
    () => undefined,
    (e: unknown) => e as Error,
  );

  expect(error?.message).toBe("fresh-harness-stop failed (2)");
});
