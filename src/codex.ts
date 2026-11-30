import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetExceeded } from "./jev.ts";

const MODEL = process.env.BURROW_CODEX_MODEL ?? "gpt-6.2-sol";
// Grouping and drafting from given examples doesn't need deep reasoning; high effort made each call take minutes.
const EFFORT = process.env.BURROW_CODEX_EFFORT ?? "medium";

let capCalls = 40;
let calls = 0;

export function setCodexBudget(maxCalls: number) {
  capCalls = maxCalls;
  calls = 0;
}

// Untrusted review text is in the prompt, and the read-only sandbox still lets tools read any file.
// Config switches alone leave the user's MCP servers and plugins callable, so Codex gets an empty
// HOME and CODEX_HOME holding only auth (symlinked so a token refresh lands in the real file),
// with the shell, exec, app connector and image tools off. The schema must be strict: every
// property required and additionalProperties false.
export async function codexJson<T>(prompt: string, schema: object): Promise<T> {
  if (calls >= capCalls) throw new BudgetExceeded(`Codex call cap of ${capCalls} reached; rerun with a higher --codex-cap to continue.`);
  calls++;
  const dir = mkdtempSync(join(tmpdir(), "burrow-codex-"));
  try {
    writeFileSync(join(dir, "schema.json"), JSON.stringify(schema));
    symlinkSync(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"), join(dir, "auth.json"));
    const args = [
      "exec", "-m", MODEL, "-c", `model_reasoning_effort="${EFFORT}"`, "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check",
      ...["shell_tool", "unified_exec", "apps", "plugins", "view_image"].flatMap((f) => ["--disable", f]),
      "-C", dir, "--output-schema", join(dir, "schema.json"), "-o", join(dir, "out.json"), "-",
    ];
    await new Promise<void>((resolve, reject) => {
      const child = spawn("codex", args, { stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, HOME: dir, CODEX_HOME: dir } });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      child.on("error", (e) => reject(new Error(`Could not start codex (is the Codex CLI installed?): ${e.message}`)));
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`codex exited ${code}: ${err.slice(-500)}`))));
      child.stdin.end(prompt);
    });
    return JSON.parse(readFileSync(join(dir, "out.json"), "utf8")) as T;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
