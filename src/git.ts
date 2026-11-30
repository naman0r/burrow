import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOME } from "./db.ts";
import { githubToken } from "./github.ts";

const MAX_BUFFER = 256 * 1024 * 1024;

// Passed per command rather than stored in the clone's config, so the token never lands on disk.
// Without a token, public repos still clone anonymously.
function auth(): string[] {
  let token: string;
  try {
    token = githubToken();
  } catch {
    return [];
  }
  return ["-c", `http.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`];
}

function git(gitDir: string, args: string[]): string {
  return execFileSync("git", ["--git-dir", gitDir, "-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Clone and fetch can take minutes on big repos, so git's progress goes straight to stderr.
function gitLoud(name: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...auth(), ...args], { stdio: ["ignore", 2, "inherit"] });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${name} exited ${code}`))));
  });
}

export async function ensureClone(repo: string): Promise<string> {
  const gitDir = join(HOME, "repos", `${repo}.git`);
  if (!existsSync(gitDir)) {
    mkdirSync(dirname(gitDir), { recursive: true });
    await gitLoud("clone", ["clone", "--bare", `https://github.com/${repo}.git`, gitDir]);
  }
  const branch = defaultBranch(gitDir);
  await gitLoud("fetch", [
    "--git-dir", gitDir, "fetch", "origin",
    `+refs/heads/${branch}:refs/heads/${branch}`,
    "+refs/pull/*/head:refs/pull/*/head",
  ]);
  return gitDir;
}

export function defaultBranch(gitDir: string): string {
  return git(gitDir, ["symbolic-ref", "--short", "HEAD"]).trim();
}

function hasCommit(gitDir: string, oid: string): boolean {
  try {
    git(gitDir, ["cat-file", "-e", `${oid}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

const fetchTried = new Set<string>();

// A commit whose branch was force-pushed away is missing from the clone, but GitHub still serves it by sha.
// Each sha is fetched at most once per process so a run over many findings does not refetch dead shas.
export function haveCommit(oid: string, has: (oid: string) => boolean, fetchOid: (oid: string) => void, tried = fetchTried): boolean {
  if (has(oid)) return true;
  if (tried.has(oid)) return false;
  tried.add(oid);
  try {
    fetchOid(oid);
  } catch {
    return false;
  }
  return has(oid);
}

export function changedNear(
  gitDir: string,
  fromOid: string,
  toOid: string,
  path: string,
  line: number,
  radius = 5,
): boolean | null {
  const have = (oid: string) =>
    haveCommit(oid, (o) => hasCommit(gitDir, o), (o) => git(gitDir, [...auth(), "fetch", "-q", "origin", o]));
  if (!have(fromOid) || !have(toOid)) return null;
  return hunksTouch(git(gitDir, ["diff", "--no-renames", "-U0", fromOid, toOid, "--", path]), line, radius);
}

// The hunks around a comment, so a model can judge whether the change actually addresses the finding.
export function diffNear(
  gitDir: string,
  fromOid: string,
  toOid: string,
  path: string,
  line: number,
  radius = 25,
  maxChars = 4000,
): string | null {
  const have = (oid: string) =>
    haveCommit(oid, (o) => hasCommit(gitDir, o), (o) => git(gitDir, [...auth(), "fetch", "-q", "origin", o]));
  if (!have(fromOid) || !have(toOid)) return null;
  return hunksNear(git(gitDir, ["diff", "--no-renames", "-U3", fromOid, toOid, "--", path]), line, radius).slice(0, maxChars);
}

export function hunksNear(diff: string, line: number, radius: number): string {
  if (/^(deleted file mode|\+\+\+ \/dev\/null)/m.test(diff)) return "(file deleted)";
  return diff.split(/^(?=@@ )/m).slice(1).filter((h) => {
    const m = /^@@ -(\d+)(?:,(\d+))? /.exec(h)!;
    const start = Number(m[1]);
    const end = start + Math.max(Number(m[2] ?? 1), 1) - 1;
    return start <= line + radius && end >= line - radius;
  }).join("");
}

// Without rename detection a rename shows up as a deletion of the old path, which counts as touched.
export function hunksTouch(diff: string, line: number, radius: number): boolean {
  if (/^(deleted file mode|\+\+\+ \/dev\/null)/m.test(diff)) return true;
  const lo = line - radius;
  const hi = line + radius;
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    // A pure insertion (count 0) sits just after old line `start`.
    const end = count === 0 ? start : start + count - 1;
    if (start <= hi && end >= lo) return true;
  }
  return false;
}

export function showFile(gitDir: string, ref: string, path: string): string | null {
  try {
    return git(gitDir, ["show", `${ref}:${path}`]);
  } catch {
    return null;
  }
}

export function fileHistory(
  gitDir: string,
  ref: string,
  pathspecs: string[],
): { oid: string; date: string; file: string; added: string }[] {
  const out = git(gitDir, [
    "log", "--reverse", "--no-renames", "--no-color", "-p", "-U0", "--format=%x01%H %cI", ref, "--", ...pathspecs,
  ]);
  const result: { oid: string; date: string; file: string; added: string }[] = [];
  let oid = "";
  let date = "";
  let file = "";
  let added: string[] = [];
  let inHeader = false;
  const flush = () => {
    if (file && added.join("").trim()) result.push({ oid, date, file, added: added.join("\n") });
    file = "";
    added = [];
  };
  for (const l of out.split("\n")) {
    if (l.startsWith("\x01")) {
      flush();
      [oid, date] = l.slice(1).split(" ");
    } else if (l.startsWith("diff --git ")) {
      flush();
      inHeader = true;
    } else if (inHeader) {
      if (l.startsWith("+++ ")) file = l === "+++ /dev/null" ? "" : l.slice(6);
      else if (l.startsWith("@@")) inHeader = false;
    } else if (l.startsWith("+")) {
      added.push(l.slice(1));
    }
  }
  flush();
  return result;
}
