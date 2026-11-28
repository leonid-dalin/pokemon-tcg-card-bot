import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const QA = "/var/home/user/.hermes/profiles/qa/cache/scratch/postmerge-358ecc9";
const NODE = "/home/user/.hermes/profiles/qa/cache/scratch/card-bot-audit/runtime/node_modules/node/bin/node";
const PRELOAD = new URL("./fixtures/generator-real-preload.mjs", import.meta.url).pathname;
const FIXTURES = join(ROOT, "tests", "fixtures", "generator-real-fixtures.json");

function prepare(work: string) {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, "src", "data"), { recursive: true });
  for (const name of ["set-index.ts", "text-index.json", "data-manifest.json"]) {
    copyFileSync(join(ROOT, "src", "data", name), join(work, "src", "data", name));
  }
}

function argv(kind: string, work: string, barrier?: string) {
  const base = [NODE, "--import", PRELOAD, join(ROOT, "dist", "scripts", kind === "set" ? "build-set-index.js" : "build-text-index.js")];
  return base;
}

function check(work: string) {
  const manifest = JSON.parse(readFileSync(join(work, "src", "data", "data-manifest.json"), "utf8")) as {
    entries: { path: string; records: number; sha256: string }[];
  };
  return manifest.entries.map((entry) => {
    const content = readFileSync(join(work, entry.path), "utf8");
    const records = entry.path.endsWith(".json") ? (JSON.parse(content) as unknown[]).length : content.split("{ id: ").length - 1;
    return { path: entry.path, records, declared: entry.records, hash: createHash("sha256").update(content, "utf8").digest("hex") === entry.sha256 };
  });
}

function runSequential(work: string, order: string[]) {
  for (const kind of order) {
    execFileSync(NODE, ["--import", PRELOAD, join(ROOT, "dist", "scripts", kind === "set" ? "build-set-index.js" : "build-text-index.js")], {
      cwd: work,
      env: { ...process.env, BUILD_SHA: "358ecc9b1d9665576dc0fd2ace9654a732d7ec12", QA_ROLE: kind, PATH: `${dirname(NODE)}:${process.env.PATH}` },
      stdio: "pipe",
    });
  }
}

function runConcurrent(work: string) {
  const barrier = join(work, "barrier");
  mkdirSync(barrier, { recursive: true });
  const children = ["set", "text"].map((kind) =>
    spawn(NODE, ["--import", PRELOAD, join(ROOT, "dist", "scripts", kind === "set" ? "build-set-index.js" : "build-text-index.js")], {
      cwd: work,
      env: { ...process.env, BUILD_SHA: "358ecc9b1d9665576dc0fd2ace9654a732d7ec12", QA_ROLE: kind, QA_BARRIER: barrier, PATH: `${dirname(NODE)}:${process.env.PATH}` },
    }),
  );
  return Promise.all(children.map((child) => new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? 1)))));
}

describe("generator dataset and manifest parity", () => {
  const scratch = join(ROOT, "tests", ".scratch", "generator-parity");
  it("keeps parity in both sequential orders", () => {
    for (const order of [["set", "text"], ["text", "set"]]) {
      const work = join(scratch, order.join("-"));
      prepare(work);
      runSequential(work, order);
      for (const row of check(work)) {
        expect(row.hash).toBe(true);
        expect(row.records).toBe(row.declared);
      }
    }
  }, 60_000);

  it("never publishes a mismatched pair under a read barrier", async () => {
    const work = join(scratch, "concurrent");
    prepare(work);
    const codes = await runConcurrent(work);
    expect(codes.every((code) => code === 0 || code === 1)).toBe(true);
    for (const row of check(work)) {
      expect(row.hash).toBe(true);
      expect(row.records).toBe(row.declared);
    }
    expect(existsSync(join(work, ".data-generators.lock"))).toBe(false);
  }, 60_000);
});
