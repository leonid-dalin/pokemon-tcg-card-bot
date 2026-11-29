import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = realpathSync(fileURLToPath(new URL("../", import.meta.url)));

describe("dependency path hygiene", () => {
  it("does not track node_modules as a dependency link", () => {
    const tracked = execFileSync("git", ["ls-files", "-s", "node_modules"], { cwd: ROOT, encoding: "utf8" });
    expect(tracked.trim()).toBe("");
    const ignored = execFileSync("git", ["check-ignore", "node_modules"], { cwd: ROOT, encoding: "utf8" });
    expect(ignored).toContain("node_modules");
  });

  it("keeps a fresh install from touching an outside sentinel", () => {
    const base = mkdtempSync(join(tmpdir(), "dependency-hygiene-"));
    const target = join(base, "outside");
    const work = join(base, "work");
    mkdirSync(target);
    mkdirSync(work);
    const sentinel = join(target, "sentinel.txt");
    writeFileSync(sentinel, "outside sentinel");
    const tree = execFileSync("git", ["write-tree"], { cwd: ROOT, encoding: "utf8" }).trim();
    const archive = execFileSync("git", ["archive", tree], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
    const tar = execFileSync("tar", ["-x", "-C", work], { input: archive });
    expect(String(tar)).toBe("");
    const entries = execFileSync("tar", ["-tf", "-"], { input: archive, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    expect(entries).not.toMatch(/^node_modules/);
    expect(readFileSync(sentinel, "utf8")).toBe("outside sentinel");
  });
});
