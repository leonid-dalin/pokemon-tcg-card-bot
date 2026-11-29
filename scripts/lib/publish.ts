import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export interface ManifestEntry {
  path: string;
  records: number;
  sha256: string;
  generatedAt: string;
}

export interface Manifest {
  version: 1;
  source: string;
  entries: ManifestEntry[];
}

export function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Writes through a temporary file in the same directory and renames it into place,
 * so an interrupted write leaves the previous file intact rather than truncated.
 */
export function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(temporary, content, "utf8");
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function entryFor(path: string, content: string, records: number, generatedAt: string): ManifestEntry {
  return { path, records, sha256: sha256(content), generatedAt };
}

export function manifestFor(source: string, entries: ManifestEntry[]): string {
  return `${JSON.stringify({ version: 1, source, entries } satisfies Manifest, null, 1)}\n`;
}

export function readManifest(path: string): Manifest | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Manifest>;
  if (parsed.version !== 1 || typeof parsed.source !== "string" || !Array.isArray(parsed.entries)) {
    throw new Error(`manifest at ${path} has an unexpected shape`);
  }
  for (const entry of parsed.entries) {
    if (
      typeof entry.path !== "string" ||
      typeof entry.records !== "number" ||
      typeof entry.sha256 !== "string" ||
      typeof entry.generatedAt !== "string"
    ) {
      throw new Error(`manifest at ${path} has a malformed entry`);
    }
  }
  return parsed as Manifest;
}

/**
 * Replaces one dataset's entry and keeps the rest. A dataset whose bytes and
 * record count are unchanged keeps its original generatedAt, so an identical
 * regeneration leaves the manifest byte-identical.
 */
export function upsertEntry(manifest: Manifest | undefined, source: string, entry: ManifestEntry): Manifest {
  const existing = manifest?.entries ?? [];
  const unchanged = existing.find(
    (held) => held.path === entry.path && held.sha256 === entry.sha256 && held.records === entry.records,
  );
  const stored = unchanged ? { ...entry, generatedAt: unchanged.generatedAt } : entry;
  // Replace at the same position so an unchanged update rewrites no bytes at all.
  const index = existing.findIndex((held) => held.path === entry.path);
  const entries = index < 0 ? [...existing, stored] : existing.map((held, at) => (at === index ? stored : held));
  return { version: 1, source: manifest?.source ?? source, entries };
}

/** True when the recorded owner process is gone, so its lock can be reclaimed. */
function ownerIsDead(lock: string): boolean {
  const raw = readFileSync(lock, "utf8").trim();
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as { code?: string }).code === "ESRCH";
  }
}

/**
 * Excludes another generator from the whole read-manifest and publish window.
 * Waiting is bounded; a run that cannot own the lock refuses without changing
 * either output, so overlapping generators cannot leave a dataset and its
 * manifest describing different content. A lock whose owner is confirmed dead
 * is reclaimed so an interrupted writer cannot block all later runs.
 */
export function withPublishLock(manifestPath: string, run: () => void): boolean {
  const directory = dirname(manifestPath);
  mkdirSync(directory, { recursive: true });
  const lock = join(directory, ".data-generators.lock");
  let handle: number | undefined;
  const deadline = Date.now() + 5_000;
  while (handle === undefined) {
    try {
      handle = openSync(lock, "wx");
      writeSync(handle, String(process.pid));
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      if (ownerIsDead(lock)) {
        rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        console.error(`another generator holds ${lock}; leaving datasets and manifest unchanged`);
        return false;
      }
      const until = Date.now() + 25;
      while (Date.now() < until) {
        // A short synchronous wait keeps the lock window simple for both scripts.
      }
    }
  }
  try {
    run();
    return true;
  } finally {
    closeSync(handle);
    rmSync(lock, { force: true });
  }
}

/** True when every manifest entry agrees with its dataset bytes and record count. */
export function manifestMatches(manifest: Manifest, read: (path: string) => string, count: (path: string, content: string) => number): boolean {
  return manifest.entries.every((entry) => {
    const content = read(entry.path);
    return sha256(content) === entry.sha256 && count(entry.path, content) === entry.records;
  });
}
