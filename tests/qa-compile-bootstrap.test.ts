import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileGenerators } from "./helpers/compile-generators.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const STATE = join(ROOT, "tests", ".scratch", "generator-compile");
const STAMP = join(STATE, "stamp");
const OUTPUTS = [
  "dist/scripts/build-set-index.js",
  "dist/scripts/build-text-index.js",
  "dist/scripts/lib/publish.js",
  "dist/src/api/tcgdex.js",
];

const missing = () => OUTPUTS.filter((output) => !existsSync(join(ROOT, output)));

describe("generator compile bootstrap", () => {
  it("recompiles when outputs are gone but the source stamp still matches", () => {
    compileGenerators();
    const stamp = readFileSync(STAMP, "utf8");
    for (const output of OUTPUTS) rmSync(join(ROOT, output), { force: true });
    expect(missing().length).toBe(OUTPUTS.length);
    compileGenerators();
    expect(missing()).toEqual([]);
    expect(readFileSync(STAMP, "utf8")).toBe(stamp);
  });

  it("recompiles after a partial output removal", () => {
    compileGenerators();
    rmSync(join(ROOT, OUTPUTS[2]!), { force: true });
    expect(existsSync(join(ROOT, OUTPUTS[2]!))).toBe(false);
    compileGenerators();
    expect(missing()).toEqual([]);
  });

  it("recompiles when the source changes", () => {
    compileGenerators();
    const original = readFileSync(STAMP, "utf8");
    const source = join(ROOT, "scripts", "lib", "publish.ts");
    const body = readFileSync(source, "utf8");
    mkdirSync(join(ROOT, "tests", ".scratch"), { recursive: true });
    writeFileSync(source, `${body}\n`);
    try {
      compileGenerators();
      expect(readFileSync(STAMP, "utf8")).not.toBe(original);
    } finally {
      writeFileSync(source, body);
      compileGenerators();
    }
    expect(readFileSync(STAMP, "utf8")).toBe(original);
  });

  it("keeps the supported generator test passing after a clean rebuild", () => {
    for (const output of OUTPUTS) rmSync(join(ROOT, output), { force: true });
    const out = execFileSync(process.execPath, [join(ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "tests/qa-generator-locks.test.ts", "-t", "reclaims a dead writer lock and republishes matching dataset and manifest", "--maxWorkers=1"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(out).toContain("1 passed");
  }, 120_000);
});
