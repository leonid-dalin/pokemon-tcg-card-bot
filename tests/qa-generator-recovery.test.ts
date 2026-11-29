import { beforeAll, describe, expect, it } from "vitest";
import { compileGenerators } from "./helpers/compile-generators.js";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const NODE = process.execPath;
const PRELOAD = fileURLToPath(new URL("./fixtures/generator-real-preload.mjs", import.meta.url));
const SCRATCH = join(ROOT, "tests", ".scratch", "generator-recovery");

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

function script(kind: string, work: string, manifest?: string) {
  const args = [NODE, "--import", PRELOAD, join(ROOT, "dist", "scripts", kind === "set" ? "build-set-index.js" : "build-text-index.js")];
  return spawnSync(NODE, args.slice(1), {
    cwd: work,
    env: { ...process.env, BUILD_SHA: "358ecc9b1d9665576dc0fd2ace9654a732d7ec12", ...(kind === "set" ? { SET_INDEX_MANIFEST: manifest } : { TEXT_INDEX_MANIFEST: manifest }), PATH: `${dirname(NODE)}:${process.env.PATH}` },
    encoding: "utf8",
  });
}

function parity(work: string, manifestPath = join(work, "src", "data", "data-manifest.json")) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: { path: string; records: number; sha256: string }[] };
  return manifest.entries.map((entry) => {
    const content = readFileSync(join(work, entry.path), "utf8");
    const records = entry.path.endsWith(".json") ? (JSON.parse(content) as unknown[]).length : content.split("{ id: ").length - 1;
    return { path: entry.path, hash: createHash("sha256").update(content, "utf8").digest("hex") === entry.sha256, count: records === entry.records };
  });
}

beforeAll(compileGenerators);

describe("generator writer recovery", () => {
  it("refuses an empty marker instead of assuming the owner is dead", () => {
    const ctx = prepare("empty-marker");
    writeFileSync(ctx.lock, "");
    const before = readFileSync(ctx.manifest, "utf8");
    const result = script("text", ctx.work);
    expect(result.status).toBe(1);
    expect(readFileSync(ctx.manifest, "utf8")).toBe(before);
    expect(existsSync(ctx.lock)).toBe(true);
  }, 60_000);

  it("reclaims a recorded dead owner and publishes matching bytes", () => {
    const ctx = prepare("dead-owner");
    writeFileSync(ctx.lock, String(999_999));
    const result = script("text", ctx.work);
    expect(result.status).toBe(0);
    expect(existsSync(ctx.lock)).toBe(false);
    expect(parity(ctx.work).every((row) => row.hash && row.count)).toBe(true);
  }, 60_000);

  it("refuses to publish when the other dataset disagrees with the manifest", () => {
    const ctx = prepare("opposite-stale");
    expect(script("text", ctx.work).status).toBe(0);
    writeFileSync(join(ctx.data, "text-index.json"), JSON.stringify([{ id: "interrupted-1", name: "Interrupted" }]) + "\n");
    const before = readFileSync(ctx.manifest, "utf8");
    const result = script("set", ctx.work);
    expect(result.status).toBe(1);
    expect(readFileSync(ctx.manifest, "utf8")).toBe(before);
    expect(existsSync(ctx.lock)).toBe(false);
  }, 60_000);

  it("repairs the pair when the interrupted writer reruns", () => {
    const ctx = prepare("same-repair");
    const published = script("text", ctx.work);
    expect(published.status).toBe(0);
    writeFileSync(join(ctx.data, "text-index.json"), JSON.stringify([{ id: "interrupted-1", name: "Interrupted" }]) + "\n");
    const refused = script("set", ctx.work);
    expect(refused.status).toBe(1);
    const repaired = script("text", ctx.work);
    expect(repaired.status).toBe(0);
    expect(parity(ctx.work).every((row) => row.hash && row.count)).toBe(true);
  }, 60_000);

  it("refuses publication when a referenced dataset is absent", () => {
    const ctx = prepare("absent-counterpart");
    expect(script("text", ctx.work).status).toBe(0);
    rmSync(join(ctx.data, "text-index.json"), { force: true });
    const before = readFileSync(ctx.manifest, "utf8");
    const result = script("set", ctx.work);
    expect(result.status).toBe(1);
    expect(readFileSync(ctx.manifest, "utf8")).toBe(before);
    expect(existsSync(ctx.lock)).toBe(false);
  }, 60_000);
});
