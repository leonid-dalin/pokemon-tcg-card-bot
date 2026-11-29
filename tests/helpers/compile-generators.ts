import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const STATE = join(ROOT, "tests", ".scratch", "generator-compile");
const STAMP = join(STATE, "stamp");
const LOCK = join(STATE, "lock");

function collect(directory: string, files: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) collect(path, files);
    else if (entry.name.endsWith(".ts")) files.push(path);
  }
}

function sourceHash(): string {
  const files: string[] = [];
  collect(join(ROOT, "src"), files);
  collect(join(ROOT, "scripts"), files);
  files.sort();
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.slice(ROOT.length));
    hash.update(readFileSync(file));
  }
  return hash.digest("hex");
}

function wait(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function compileGenerators(): void {
  const hash = sourceHash();
  mkdirSync(STATE, { recursive: true });
  const fresh = () => existsSync(STAMP) && readFileSync(STAMP, "utf8") === hash;
  for (let attempt = 0; attempt < 600 && !fresh(); attempt += 1) {
    let owned = false;
    try {
      mkdirSync(LOCK);
      owned = true;
    } catch {
      wait(50);
      continue;
    }
    try {
      if (fresh()) break;
      execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.json")], {
        cwd: ROOT,
        stdio: "pipe",
      });
      writeFileSync(STAMP, hash);
    } finally {
      rmSync(LOCK, { recursive: true, force: true });
    }
  }
  if (!fresh()) throw new Error("generator source compilation did not complete");
}
