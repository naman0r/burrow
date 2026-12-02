import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

// Runs in an empty dir with its own BURROW_HOME, so no .env or real database is read.
function cli(...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "burrow-cli-"));
  try {
    return spawnSync(process.execPath, [CLI, "report", "o/r", ...args], { cwd: dir, env: { ...process.env, BURROW_HOME: dir }, encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("rejects numeric options that are not finite and non-negative", () => {
  for (const [flag, v] of [["top", "abc"], ["top", ""], ["jev-cap", "-1"], ["codex-cap", "Infinity"], ["jev-cap", "NaN"]]) {
    const r = cli(`--${flag}=${v}`);
    assert.equal(r.status, 1, `--${flag}=${v}`);
    assert.match(r.stderr, new RegExp(`--${flag} must be a finite non-negative number, got "${v}"`));
  }
  assert.equal(cli("--top=0", "--jev-cap=0.5").status, 0);
});

test("--reviewer takes known review bot ids only", () => {
  for (const v of ["nope", "coderabbit,nope", ""]) {
    const r = cli(`--reviewer=${v}`);
    assert.equal(r.status, 1, v);
    assert.match(r.stderr, new RegExp(`--reviewer takes a comma separated list of: coderabbit, codex, .*\\. Got "${v}"\\.`));
  }
  assert.equal(cli("--reviewer=coderabbit, greptile").status, 0);
});
