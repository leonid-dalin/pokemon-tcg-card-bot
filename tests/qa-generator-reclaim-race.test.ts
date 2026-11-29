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
const SCRATCH = join(ROOT, "tests", ".scratch", "generator-reclaim-race");

beforeAll(compileGenerators);

describe("simultaneous generator reclaimers", () => {
  it("lets only one writer own a dead lock and keeps manifest parity", async () => {
    const work = join(SCRATCH, "race");
    rmSync(work, { recursive: true, force: true });
    const data = join(work, "src", "data");
    mkdirSync(data, { recursive: true });
    for (const file of ["set-index.ts", "text-index.json", "data-manifest.json"]) {
      copyFileSync(join(ROOT, "src", "data", file), join(data, file));
    }
    const lock = join(data, ".data-generators.lock");
    writeFileSync(lock, String(999_999));
    const barrier = join(work, "barrier");
    mkdirSync(barrier, { recursive: true });
    const children = ["set", "text"].map((kind) =>
      spawn(NODE, ["--import", PRELOAD, join(ROOT, "dist", "scripts", kind === "set" ? "build-set-index.js" : "build-text-index.js")], {
        cwd: work,
        env: { ...process.env, BUILD_SHA: "358ecc9b1d9665576dc0fd2ace9654a732d7ec12", QA_ROLE: kind, QA_BARRIER: barrier, PATH: `${dirname(NODE)}:${process.env.PATH}` },
      }),
    );
    const codes = await Promise.all(children.map((child) => new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? 1)))));
    expect(existsSync(lock)).toBe(false);
    expect(codes.filter((code) => code === 0).length).toBeGreaterThanOrEqual(1);
    const manifest = JSON.parse(readFileSync(join(data, "data-manifest.json"), "utf8")) as { entries: { path: string; records: number; sha256: string }[] };
    for (const entry of manifest.entries) {
      const content = readFileSync(join(work, entry.path), "utf8");
      const records = entry.path.endsWith(".json") ? (JSON.parse(content) as unknown[]).length : content.split("{ id: ").length - 1;
      expect(createHash("sha256").update(content, "utf8").digest("hex")).toBe(entry.sha256);
      expect(records).toBe(entry.records);
    }
  }, 60_000);
});
