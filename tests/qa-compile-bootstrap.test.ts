import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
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
