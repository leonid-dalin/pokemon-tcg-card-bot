import { beforeAll, describe, expect, it } from "vitest";
import { compileGenerators } from "./helpers/compile-generators.js";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const NODE = process.execPath;
const PRELOAD = fileURLToPath(new URL("./fixtures/generator-real-preload.mjs", import.meta.url));
const SCRATCH = join(ROOT, "tests", ".scratch", "generator-creation-window");

function prepare(name: string) {
  const work = join(SCRATCH, name);
  rmSync(work, { recursive: true, force: true });
  const data = join(work, "src", "data");
  mkdirSync(data, { recursive: true });
  for (const file of ["set-index.ts", "text-index.json", "data-manifest.json"]) {
    copyFileSync(join(ROOT, "src", "data", file), join(data, file));
  }
  return { work, data, lock: join(data, ".data-generators.lock"), manifest: join(data, "data-manifest.json") };
}

function launch(work: string, kind: string, extra: string[] = []) {
  return spawn(NODE, ["--import", PRELOAD, ...extra, join(ROOT, "dist", "scripts", `build-${kind}-index.js`)], {
    cwd: work,
    env: { ...process.env, BUILD_SHA: "358ecc9b1d9665576dc0fd2ace9654a732d7ec12", QA_ROLE: kind, PATH: `${dirname(NODE)}:${process.env.PATH}` },
  });
}

async function reap(children: ReturnType<typeof spawn>[]) {
  return Promise.all(children.map((child) => new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? 1)))));
}

beforeAll(compileGenerators);

describe("generator live creation window", () => {
  it("does not steal a live creator's empty marker", async () => {
    const ctx = prepare("empty-window");
    const emptyHook = join(ctx.work, "empty-hook.mjs");
    const marker = join(ctx.work, "pid-written");
    writeFileSync(emptyHook, [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url); const fs = require("node:fs");',
      'const open = fs.openSync; const write = fs.writeSync;',
      'let held = false;',
      'fs.openSync = function (p, flags, ...rest) {',
      '  const fd = open.call(this, p, flags, ...rest);',
      '  if (String(p).endsWith(".data-generators.lock") && !held && String(flags).includes("x")) {',
      '    held = true;',
      `    while (!fs.existsSync("${marker}")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);`,
      '  }',
      '  return fd; };',
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));
    const creator = launch(ctx.work, "set", [`--import`, emptyHook]);
    for (let i = 0; i < 2000 && !existsSync(ctx.lock); i += 1) {
      await new Promise((r) => setTimeout(r, 3));
    }
    expect(existsSync(ctx.lock)).toBe(true);
    expect(readFileSync(ctx.lock, "utf8").trim()).toBe("");
    const inodeBefore = statSync(ctx.lock).ino;
    const contender = launch(ctx.work, "text");
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(ctx.lock)).toBe(true);
    expect(readFileSync(ctx.lock, "utf8").trim()).toBe("");
    expect(statSync(ctx.lock).ino).toBe(inodeBefore);
    writeFileSync(marker, "1");
    const codes = await reap([creator, contender]);
    expect(codes).toEqual([0, 0]);
    expect(existsSync(ctx.lock)).toBe(false);
  }, 30_000);
});
