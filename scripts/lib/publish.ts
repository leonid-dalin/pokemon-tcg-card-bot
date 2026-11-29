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

/** The live owner pid in a marker, or undefined for an empty or malformed marker. */
function ownerPid(lock: string): number | undefined {
  let raw: string;
  try {
    raw = readFileSync(lock, "utf8").trim();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ESRCH";
  }
}

/**
 * Excludes another generator from the whole read-manifest and publish window.
 * Waiting is bounded; a run that cannot own the lock refuses without changing
 * either output, so overlapping generators cannot leave a dataset and its
 * manifest describing different content. A lock whose owner is confirmed dead
 * is reclaimed so an interrupted writer cannot block all later runs.
 */
function pause(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  }
}

export function withPublishLock(manifestPath: string, run: () => void, validate?: () => boolean): boolean {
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
      const owner = ownerPid(lock);
      if (owner !== undefined && !pidAlive(owner)) {
        // Move the stale marker aside atomically. Only one reclaimer wins the
        // rename; the rest see the new live owner or create the next marker.
        const claim = join(directory, `.data-generators.${process.pid}.claim`);
        try {
          renameSync(lock, claim);
        } catch (claimError) {
          if ((claimError as { code?: string }).code === "ENOENT") continue;
          throw claimError;
        }
        const claimed = ownerPid(claim);
        if (claimed !== owner && !existsSync(lock)) renameSync(claim, lock);
        else rmSync(claim, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        console.error(`another generator holds ${lock}; leaving datasets and manifest unchanged`);
        return false;
      }
      pause(25);
    }
  }
  try {
    if (validate && !validate()) return false;
    run();
    return true;
  } finally {
    closeSync(handle);
    rmSync(lock, { force: true });
  }
}

export function manifestIsCoherent(path: string, target: string): boolean {
  const manifest = readManifest(path);
  if (!manifest) return true;
  return manifest.entries
    .filter((entry) => entry.path !== target)
    .every((entry) => {
      if (!existsSync(entry.path)) return false;
      const content = readFileSync(entry.path, "utf8");
      const records = entry.path.endsWith(".json") ? (JSON.parse(content) as unknown[]).length : content.split("{ id: ").length - 1;
      return sha256(content) === entry.sha256 && records === entry.records;
    });
}

export function manifestMatches(manifest: Manifest, read: (path: string) => string, count: (path: string, content: string) => number): boolean {
  return manifest.entries.every((entry) => {
    const content = read(entry.path);
    return sha256(content) === entry.sha256 && count(entry.path, content) === entry.records;
  });
}
