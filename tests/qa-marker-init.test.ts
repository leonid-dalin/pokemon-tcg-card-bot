import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileGenerators } from "./helpers/compile-generators.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const NODE = process.execPath;
const SCRATCH = join(ROOT, "tests", ".scratch", "marker-init");
const MODULE = join(ROOT, "dist", "scripts", "lib", "publish.js");

beforeAll(compileGenerators);

function probe(name: string): { refused: boolean; markerLeft: boolean; ranOnRetry: boolean } {
  const work = join(SCRATCH, name);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const result = join(work, "result.json");
  const manifest = join(work, "data-manifest.json");
  const lock = join(work, ".data-generators.lock");
  const hook = join(work, "write-hook.mjs");
  const script = join(work, "probe.mjs");
  writeFileSync(hook, [
    'import { createRequire } from "node:module";',
    'const require = createRequire(import.meta.url); const fs = require("node:fs");',
    'const write = fs.writeSync; let faulted = false;',
    'fs.writeSync = function (fd, ...rest) {',
    '  if (!faulted) { faulted = true; throw new Error("injected marker write fault"); }',
    '  return write.call(this, fd, ...rest); };',
    'require("node:module").syncBuiltinESMExports();',
  ].join("\n"));
  writeFileSync(script, [
    `import { withPublishLock } from ${JSON.stringify(MODULE)};`,
    'import { existsSync, writeFileSync } from "node:fs";',
    'let refused = false, ranOnRetry = false;',
    `try { withPublishLock(${JSON.stringify(manifest)}, () => {}); } catch { refused = true; }`,
    `const markerLeft = existsSync(${JSON.stringify(lock)});`,
    `withPublishLock(${JSON.stringify(manifest)}, () => { ranOnRetry = true; });`,
    `writeFileSync(${JSON.stringify(result)}, JSON.stringify({ refused, markerLeft, ranOnRetry }));`,
  ].join("\n"));
  execFileSync(NODE, ["--import", hook, script], { cwd: work, stdio: "pipe" });
  return JSON.parse(readFileSync(result, "utf8")) as { refused: boolean; markerLeft: boolean; ranOnRetry: boolean };
}

describe("publish marker initialisation", () => {
  it("removes only its own marker when the pid write fails", () => {
    const result = probe("write-fault");
    expect(result.refused).toBe(true);
    expect(result.markerLeft).toBe(false);
    expect(result.ranOnRetry).toBe(true);
  });
});
