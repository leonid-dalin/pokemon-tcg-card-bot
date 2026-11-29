import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const NODE = process.execPath;
const PRELOAD = fileURLToPath(new URL("./fixtures/generator-real-preload.mjs", import.meta.url));
const SCRATCH = join(ROOT, "tests", ".scratch", "generator-lock-recovery");

function prepare(work: string) {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, "src", "data"), { recursive: true });
  for (const name of ["set-index.ts", "text-index.json", "data-manifest.json"]) {
    copyFileSync(join(ROOT, "src", "data", name), join(work, "src", "data", name));
  }
}

function run(kind: string, work: string, manifest?: string) {
  return spawn(NODE, ["--import", PRELOAD, join(ROOT, "dist", "scripts", kind === "set" ? "build-set-index.js" : "build-text-index.js")], {
    cwd: work,
    env: {
      ...process.env,
      BUILD_SHA: "358ecc9b1d9665576dc0fd2ace9654a732d7ec12",
      ...(kind === "set" ? { SET_INDEX_MANIFEST: manifest } : { TEXT_INDEX_MANIFEST: manifest }),
      PATH: `${dirname(NODE)}:${process.env.PATH}`,
    },
  });
}

function wait(child: ReturnType<typeof spawn>) {
  return new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
}

function check(work: string, manifestPath = join(work, "src", "data", "data-manifest.json")) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: { path: string; records: number; sha256: string }[] };
  return manifest.entries.map((entry) => {
    const content = readFileSync(join(work, entry.path), "utf8");
    return {
      records: entry.path.endsWith(".json") ? (JSON.parse(content) as unknown[]).length : content.split("{ id: ").length - 1,
      declared: entry.records,
      hash: createHash("sha256").update(content, "utf8").digest("hex") === entry.sha256,
    };
  });
}

beforeAll(() => {
  // Tests run before build in CI, so compile the exact checkout once here.
  if (!existsSync(join(ROOT, "dist", "scripts", "build-text-index.js"))) {
    execFileSync(NODE, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.json")], {
      cwd: ROOT,
      stdio: "pipe",
    });
  }
});

describe("generator lock recovery and manifest overrides", () => {
  it("reclaims a dead writer lock and republishes matching dataset and manifest", async () => {
    const work = join(SCRATCH, "dead-writer");
    prepare(work);
    const lock = join(work, "src", "data", ".data-generators.lock");
    writeFileSync(lock, String(999_999));
    expect(await wait(run("text", work))).toBe(0);
    expect(await wait(run("set", work))).toBe(0);
    expect(existsSync(lock)).toBe(false);
    expect(check(work).every((row) => row.hash && row.records === row.declared && row.records === 2)).toBe(true);
  }, 60_000);

  it("refuses a live owner without stealing its lock", async () => {
    const work = join(SCRATCH, "live-owner");
    prepare(work);
    const lock = join(work, "src", "data", ".data-generators.lock");
    writeFileSync(lock, String(process.pid));
    const before = readFileSync(join(work, "src", "data", "text-index.json"), "utf8");
    expect(await wait(run("text", work))).toBe(1);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(work, "src", "data", "text-index.json"), "utf8")).toBe(before);
  }, 60_000);

  it("publishes to a new manifest directory under both overrides", () => {
    for (const kind of ["set", "text"]) {
      const work = join(SCRATCH, `manifest-${kind}`);
      prepare(work);
      const manifest = join(work, "custom", "nested", "data-manifest.json");
      const result = spawnSync(NODE, ["--import", PRELOAD, join(ROOT, "dist", "scripts", kind === "set" ? "build-set-index.js" : "build-text-index.js")], {
        cwd: work,
        env: { ...process.env, BUILD_SHA: "358ecc9b1d9665576dc0fd2ace9654a732d7ec12", [kind === "set" ? "SET_INDEX_MANIFEST" : "TEXT_INDEX_MANIFEST"]: "custom/nested/data-manifest.json", PATH: `${dirname(NODE)}:${process.env.PATH}` },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(existsSync(manifest)).toBe(true);
      expect(check(work, manifest).every((row) => row.hash && row.records === row.declared)).toBe(true);
      expect(existsSync(join(dirname(manifest), ".data-generators.lock"))).toBe(false);
    }
  }, 60_000);

  it("refuses a malformed manifest before writing the dataset", () => {
    const work = join(SCRATCH, "malformed");
    prepare(work);
    const manifest = join(work, "src", "data", "data-manifest.json");
    writeFileSync(manifest, "not json");
    const target = join(work, "src", "data", "text-index.json");
    const before = readFileSync(target, "utf8");
    const result = spawnSync(NODE, ["--import", PRELOAD, join(ROOT, "dist", "scripts", "build-text-index.js")], {
      cwd: work,
      env: { ...process.env, BUILD_SHA: "358ecc9b1d9665576dc0fd2ace9654a732d7ec12", PATH: `${dirname(NODE)}:${process.env.PATH}` },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(readFileSync(target, "utf8")).toBe(before);
    expect(readFileSync(manifest, "utf8")).toBe("not json");
  }, 60_000);
});
