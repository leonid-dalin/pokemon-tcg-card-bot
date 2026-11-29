import { beforeAll, describe, expect, it } from "vitest";
import { compileGenerators } from "./helpers/compile-generators.js";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const NODE = process.execPath;
const PRELOAD = fileURLToPath(new URL("./fixtures/generator-real-preload.mjs", import.meta.url));
const SCRATCH = join(ROOT, "tests", ".scratch", "generator-exclusion");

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

function parity(work: string) {
  const manifest = JSON.parse(readFileSync(join(work, "src", "data", "data-manifest.json"), "utf8")) as { entries: { path: string; records: number; sha256: string }[] };
  return manifest.entries.map((entry) => {
    const target = join(work, entry.path);
    if (!existsSync(target)) return { path: entry.path, ok: false, reason: "missing" };
    const content = readFileSync(target, "utf8");
    const records = entry.path.endsWith(".json") ? (JSON.parse(content) as unknown[]).length : content.split("{ id: ").length - 1;
    return {
      path: entry.path,
      ok: createHash("sha256").update(content, "utf8").digest("hex") === entry.sha256 && records === entry.records,
      reason: "",
    };
  });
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

describe("generator lock exclusion", () => {
  it("keeps one owner when two reclaimers confirm a dead marker together", async () => {
    const ctx = prepare("reclaim-race");
    writeFileSync(ctx.lock, String(999_999));
    const barrier = join(ctx.work, "barrier");
    mkdirSync(barrier, { recursive: true });
    const hook = join(ctx.work, "hook.mjs");
    writeFileSync(hook, [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url); const fs = require("node:fs");',
      'const read = fs.readFileSync; let waited = false;',
      'fs.readFileSync = function (p, ...rest) {',
      '  const value = read.call(this, p, ...rest);',
      '  if (String(p).endsWith(".data-generators.lock") && String(value).trim() === "999999" && !waited) {',
      '    waited = true;',
      `    fs.writeFileSync("${barrier}/" + (process.env.QA_ROLE || "x") + ".seen", "1");`,
      `    const start = Date.now(); while (!fs.existsSync("${barrier}/set.seen") || !fs.existsSync("${barrier}/text.seen")) {`,
      '      if (Date.now() - start > 8000) throw new Error("race barrier timeout"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); } }',
      '  return value; };',
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));
    const children = ["set", "text"].map((kind) => launch(ctx.work, kind, [`--import`, hook]));
    const stderr = ["set", "text"].map(() => "");
    children.forEach((child, index) => {
      child.stderr?.on("data", (chunk: Buffer) => { stderr[index] += chunk.toString(); });
    });
    const codes = await reap(children);
    expect(codes.filter((code) => code !== 0).map((_, index) => stderr[index])).toEqual([]);
    expect(existsSync(ctx.lock)).toBe(false);
    expect(codes.filter((code) => code === 0).length).toBeGreaterThanOrEqual(1);
    expect(parity(ctx.work).every((row) => row.ok)).toBe(true);
  }, 60_000);

  it("never moves the shared lock away while reclaiming a dead marker", async () => {
    const ctx = prepare("reclaim-no-unlink");
    writeFileSync(ctx.lock, String(999_999));
    const log = join(ctx.work, "rename.log");
    const hook = join(ctx.work, "rename-hook.mjs");
    writeFileSync(hook, [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url); const fs = require("node:fs");',
      'const rename = fs.renameSync;',
      'fs.renameSync = function (from, to, ...rest) {',
      `  if (String(from).endsWith(".data-generators.lock")) fs.appendFileSync(${JSON.stringify(log)}, "SOURCE\\n");`,
      '  return rename.call(this, from, to, ...rest); };',
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));
    const children = ["set", "text"].map((kind) => launch(ctx.work, kind, ["--import", hook]));
    for (const child of children) child.env = { ...child.env, QA_RENAME_LOG: log };
    const codes = await reap(children);
    expect(codes.every((code) => code === 0)).toBe(true);
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain("SOURCE");
    expect(existsSync(ctx.lock)).toBe(false);
    expect(parity(ctx.work).every((row) => row.ok)).toBe(true);
  }, 60_000);

  it("refuses a reclaimer while a live creator's marker is present", async () => {
    const ctx = prepare("live-owner");
    writeFileSync(ctx.lock, String(process.pid));
    const before = readFileSync(ctx.manifest, "utf8");
    const child = launch(ctx.work, "text");
    const codes = await reap([child]);
    expect(codes[0]).toBe(1);
    expect(readFileSync(ctx.manifest, "utf8")).toBe(before);
    expect(existsSync(ctx.lock)).toBe(true);
  }, 60_000);

  it("recovers a reclaim token left empty by an interrupted writer", async () => {
    const ctx = prepare("empty-reclaim-token");
    writeFileSync(ctx.lock, String(999_999));
    const reclaimLock = join(ctx.data, ".data-generators.reclaim");
    writeFileSync(reclaimLock, "");
    const child = launch(ctx.work, "text");
    const code = (await reap([child]))[0];
    expect(code).toBe(0);
    expect(existsSync(ctx.lock)).toBe(false);
    expect(existsSync(reclaimLock)).toBe(false);
    expect(parity(ctx.work).every((row) => row.ok)).toBe(true);
  }, 60_000);

  it("never removes a replacement reclaim token when recovering a stale one", async () => {
    const ctx = prepare("stale-token-bound");
    writeFileSync(ctx.lock, String(999_999));
    const reclaimLock = join(ctx.data, ".data-generators.reclaim");
    writeFileSync(reclaimLock, String(999_999));
    const hook = join(ctx.work, "stale-hook.mjs");
    writeFileSync(hook, [
      'import { createRequire } from "node:module";',
      'const require = createRequire(import.meta.url); const fs = require("node:fs");',
      'const link = fs.linkSync; let armed = false;',
      'fs.linkSync = function (from, to, ...rest) {',
      `  const result = link.call(this, from, to, ...rest); if (!armed && String(from).endsWith(".data-generators.reclaim") && String(to).endsWith(".pin")) {`,
      '    armed = true;',
      `    fs.rmSync(${JSON.stringify(reclaimLock)}, { force: true });`,
      `    fs.writeFileSync(${JSON.stringify(reclaimLock)}, String(${process.pid}));`,
      '  } return result; };',
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));
    const child = launch(ctx.work, "text", ["--import", hook]);
    const code = (await reap([child]))[0];
    expect(code).toBe(1);
    expect(existsSync(ctx.lock)).toBe(true);
    expect(readFileSync(reclaimLock, "utf8").trim()).toBe(String(process.pid));
  }, 60_000);
});
