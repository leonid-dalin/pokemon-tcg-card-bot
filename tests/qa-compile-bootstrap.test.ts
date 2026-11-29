import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../", import.meta.url));
const STATE = join(REPO, "tests", ".scratch", "compile-bootstrap");
const OUTPUTS = [
  "dist/scripts/build-set-index.js",
  "dist/scripts/build-text-index.js",
  "dist/scripts/lib/publish.js",
  "dist/src/api/tcgdex.js",
];

function isolated(): string {
  rmSync(STATE, { recursive: true, force: true });
  mkdirSync(join(STATE, "tests", "helpers"), { recursive: true });
  for (const name of ["src", "scripts"]) cpSync(join(REPO, name), join(STATE, name), { recursive: true });
  for (const name of ["package.json", "tsconfig.json"]) cpSync(join(REPO, name), join(STATE, name));
  cpSync(join(REPO, "tests", "helpers", "compile-generators.ts"), join(STATE, "tests", "helpers", "compile-generators.ts"));
  symlinkSync(join(REPO, "node_modules"), join(STATE, "node_modules"), "dir");
  return STATE;
}

function compile(root: string): void {
  execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(root, "tsconfig.json")], {
    cwd: root,
    stdio: "pipe",
  });
}

function runHelper(root: string): void {
  const probe = join(root, "probe.mjs");
  writeFileSync(probe, [
    `import { compileGenerators } from ${JSON.stringify(join(root, "tests", "helpers", "compile-generators.ts"))};`,
    "compileGenerators();",
  ].join("\n"));
  execFileSync(process.execPath, [probe], { cwd: root, stdio: "pipe" });
}

const missing = (root: string) => OUTPUTS.filter((output) => !existsSync(join(root, output)));

describe("generator compile bootstrap", () => {
  it("recompiles when outputs are gone but the source stamp still matches", () => {
    const root = isolated();
    compile(root);
    runHelper(root);
    const stampPath = join(root, "tests", ".scratch", "generator-compile", "stamp");
    const stamp = readFileSync(stampPath, "utf8");
    for (const output of OUTPUTS) rmSync(join(root, output), { force: true });
    expect(missing(root).length).toBe(OUTPUTS.length);
    runHelper(root);
    expect(missing(root)).toEqual([]);
    expect(readFileSync(stampPath, "utf8")).toBe(stamp);
  });

  it("recompiles after a partial output removal", () => {
    const root = isolated();
    compile(root);
    runHelper(root);
    rmSync(join(root, OUTPUTS[2]!), { force: true });
    expect(existsSync(join(root, OUTPUTS[2]!))).toBe(false);
    runHelper(root);
    expect(missing(root)).toEqual([]);
  });

  it("recompiles when the source changes", () => {
    const root = isolated();
    compile(root);
    runHelper(root);
    const stampPath = join(root, "tests", ".scratch", "generator-compile", "stamp");
    const original = readFileSync(stampPath, "utf8");
    const source = join(root, "scripts", "lib", "publish.ts");
    writeFileSync(source, `${readFileSync(source, "utf8")}\n`);
    runHelper(root);
    expect(readFileSync(stampPath, "utf8")).not.toBe(original);
  });

  it("recompiles when only tsconfig.json changes", () => {
    const root = isolated();
    compile(root);
    runHelper(root);
    const stampPath = join(root, "tests", ".scratch", "generator-compile", "stamp");
    const original = readFileSync(stampPath, "utf8");
    const config = join(root, "tsconfig.json");
    writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\n\n`);
    runHelper(root);
    expect(readFileSync(stampPath, "utf8")).not.toBe(original);
  });

  it("keeps a lock replaced between the dead check and the reclaim rename", () => {
    const root = isolated();
    compile(root);
    runHelper(root);
    const state = join(root, "tests", ".scratch", "generator-compile");
    const lock = join(state, "lock");
    for (const output of OUTPUTS) rmSync(join(root, output), { force: true });
    rmSync(lock, { recursive: true, force: true });
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), String(999_999));
    // When the reclaimer reads the dead owner, swap in a fresh live lock before
    // it renames. The stale claim must be put back, not deleted.
    const hook = join(root, "owner-hook.mjs");
    const ownerPath = join(lock, "owner");
    const freshLock = join(state, "fresh-lock");
    writeFileSync(hook, [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url); const fs = require("node:fs");',
      'const read = fs.readFileSync; let armed = false;',
      'fs.readFileSync = function (p, ...rest) {',
      `  const value = read.call(this, p, ...rest); if (!armed && String(p) === ${JSON.stringify(ownerPath)} && String(value).trim() === "999999") {`,
      '    armed = true;',
      `    fs.renameSync(${JSON.stringify(lock)}, ${JSON.stringify(freshLock)});`,
      `    fs.mkdirSync(${JSON.stringify(lock)});`,
      `    fs.writeFileSync(${JSON.stringify(ownerPath)}, "1");`,
      '  } return value; };',
      'Atomics.wait = () => "ok";',
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));
    const probe = join(root, "probe-hook.mjs");
    writeFileSync(probe, [
      `import { compileGenerators } from ${JSON.stringify(join(root, "tests", "helpers", "compile-generators.ts"))};`,
      "compileGenerators();",
    ].join("\n"));
    expect(() => execFileSync(process.execPath, ["--import", hook, probe], { cwd: root, stdio: "pipe" })).toThrow(/did not complete/);
    // The live replacement lock must survive the stale reclaim attempt.
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(ownerPath, "utf8").trim()).toBe("1");
  });

  it("removes the lock when writing its owner fails", () => {
    const root = isolated();
    const state = join(root, "tests", ".scratch", "generator-compile");
    const lock = join(state, "lock");
    const ownerPath = join(lock, "owner");
    const hook = join(root, "owner-hook.mjs");
    writeFileSync(hook, [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url); const fs = require("node:fs");',
      'const write = fs.writeFileSync; let faulted = false;',
      'fs.writeFileSync = function (p, ...rest) {',
      `  if (!faulted && String(p) === ${JSON.stringify(ownerPath)}) { faulted = true; throw new Error("injected owner write fault"); }`,
      '  return write.call(this, p, ...rest); };',
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));
    const probe = join(root, "probe-owner.mjs");
    writeFileSync(probe, [
      `import { compileGenerators } from ${JSON.stringify(join(root, "tests", "helpers", "compile-generators.ts"))};`,
      "compileGenerators();",
    ].join("\n"));
    expect(() => execFileSync(process.execPath, ["--import", hook, probe], { cwd: root, stdio: "pipe" })).toThrow(/injected owner write fault/);
    expect(existsSync(lock)).toBe(false);
    expect(() => runHelper(root)).not.toThrow();
    expect(missing(root)).toEqual([]);
  });

  it("recovers a compile lock left by a dead owner", () => {
    const root = isolated();
    compile(root);
    runHelper(root);
    const lock = join(root, "tests", ".scratch", "generator-compile", "lock");
    rmSync(lock, { recursive: true, force: true });
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), String(999_999));
    // Remove outputs so compilation must acquire the lock, not short-circuit.
    for (const output of OUTPUTS) rmSync(join(root, output), { force: true });
    expect(missing(root).length).toBe(OUTPUTS.length);
    expect(() => runHelper(root)).not.toThrow();
    expect(missing(root)).toEqual([]);
  });
});
