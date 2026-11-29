import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const STATE = join(ROOT, "tests", ".scratch", "generator-compile");
const STAMP = join(STATE, "stamp");
const LOCK = join(STATE, "lock");
const OUTPUTS = [
  "dist/scripts/build-set-index.js",
  "dist/scripts/build-text-index.js",
  "dist/scripts/lib/publish.js",
  "dist/src/api/tcgdex.js",
];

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
  hash.update(readFileSync(join(ROOT, "tsconfig.json")));
  return hash.digest("hex");
}

function wait(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockOwner(): number | undefined {
  try {
    const raw = readFileSync(join(LOCK, "owner"), "utf8").trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ESRCH";
  }
}

export function compileGenerators(): void {
  const hash = sourceHash();
  mkdirSync(STATE, { recursive: true });
  const fresh = () => OUTPUTS.every((output) => existsSync(join(ROOT, output))) && existsSync(STAMP) && readFileSync(STAMP, "utf8") === hash;
  for (let attempt = 0; attempt < 600 && !fresh(); attempt += 1) {
    let owned = false;
    try {
      mkdirSync(LOCK);
      writeFileSync(join(LOCK, "owner"), String(process.pid));
      owned = true;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      let inode: number | undefined;
      try {
        inode = statSync(LOCK).ino;
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") throw error;
      }
      const owner = lockOwner();
      if (inode !== undefined && owner !== undefined && !pidAlive(owner)) {
        const tag = `${process.pid}.${Date.now()}`;
        const claim = join(STATE, `lock.${tag}.claim`);
        try {
          renameSync(LOCK, claim);
        } catch (claimError) {
          if ((claimError as { code?: string }).code === "ENOENT") {
            wait(50);
            continue;
          }
          throw claimError;
        }
        if (statSync(claim).ino === inode) {
          rmSync(claim, { recursive: true, force: true });
          continue;
        }
        // A replacement appeared between the check and the rename; put back
        // the instance we moved, but never clobber its replacement.
        if (!existsSync(LOCK)) renameSync(claim, LOCK);
        else rmSync(claim, { recursive: true, force: true });
      }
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
