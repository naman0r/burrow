#!/usr/bin/env node
import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { REVIEWERS } from "./reviewers.ts";
import type { Reviewer } from "./types.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const IDS = Object.keys(REVIEWERS) as Reviewer[];

const USAGE = `burrow: turn recurring review bot findings into rules your coding agents follow

Usage: burrow <command> <owner/repo> [options]

Commands:
  collect    Pull PRs, review threads and commits from GitHub
  outcomes   Decide what happened to each review bot finding
  patterns   Group review bot findings into recurring patterns
  propose    Draft AGENTS.md rules for the top patterns
  measure    Compare pattern rates before and after instruction file changes
  report     Write report.md
  analyze    Run collect, outcomes, patterns, propose and report
  sample     Pick findings for a labeled test set
  eval       Score outcomes against labels.json
  demo       Write a sample report from made-up data (no keys or repository needed)

Options:
  --jev-cap <usd>      Stop when Jev spend reaches this (default 3)
  --codex-cap <calls>  Stop after this many Codex calls (default 40)
  --top <n>            Patterns to draft rules for (default 15)
  --reviewer <ids>     Only use findings from these review bots, comma separated (default all):
                       ${IDS.join(", ")}
  --full               collect: refetch every PR instead of stopping at the first unchanged one
  --fresh              outcomes: delete this repo's outcomes and decide them all again
  -h, --help
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "jev-cap": { type: "string", default: "3" },
    "codex-cap": { type: "string", default: "40" },
    top: { type: "string", default: "15" },
    reviewer: { type: "string" },
    full: { type: "boolean" },
    fresh: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const [command, repo] = positionals;
if (values.help || !command) {
  console.log(USAGE);
  process.exit(0);
}
if (command === "demo") {
  await (await import("./demo.ts")).runDemo();
  process.exit(0);
}
if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.error("Give a repository as owner/name.\n\n" + USAGE);
  process.exit(1);
}

const num = (flag: "jev-cap" | "codex-cap" | "top") => {
  const v = values[flag];
  const n = Number(v);
  if (!v.trim() || !Number.isFinite(n) || n < 0) {
    console.error(`--${flag} must be a finite non-negative number, got "${v}".`);
    process.exit(1);
  }
  return n;
};
const reviewers = values.reviewer?.split(",").map((r) => r.trim()) as Reviewer[] | undefined;
if (reviewers && !reviewers.every((r) => IDS.includes(r))) {
  console.error(`--reviewer takes a comma separated list of: ${IDS.join(", ")}. Got "${values.reviewer}".`);
  process.exit(1);
}
const opts = { jevCap: num("jev-cap"), codexCap: num("codex-cap"), top: num("top"), reviewers };

const commands: Record<string, () => Promise<unknown>> = {
  collect: async () => (await import("./collect.ts")).collect(repo, { full: values.full }),
  outcomes: async () => (await import("./outcomes.ts")).runOutcomes(repo, { ...opts, fresh: values.fresh }),
  patterns: async () => (await import("./patterns.ts")).runPatterns(repo, opts),
  propose: async () => (await import("./propose.ts")).runPropose(repo, opts),
  measure: async () => (await import("./measure.ts")).runMeasure(repo, opts),
  report: async () => (await import("./report.ts")).runReport(repo, opts),
  sample: async () => (await import("./evaluate.ts")).runSample(repo),
  eval: async () => (await import("./evaluate.ts")).runEval(repo),
  analyze: async () => {
    for (const step of ["collect", "outcomes", "patterns", "propose", "report"]) {
      console.log(`\n== ${step}`);
      try {
        await commands[step]();
      } catch (err) {
        // A spent budget stops that step; later steps still run on what is stored.
        if (!(err instanceof BudgetExceeded)) throw err;
        console.error(err.message);
      }
    }
  },
};

const run = commands[command];
if (!run) {
  console.error(`Unknown command: ${command}\n\n${USAGE}`);
  process.exit(1);
}

// Imported after .env loads, since db.ts and codex.ts read the environment at import time.
const { BudgetExceeded, setJevBudget } = await import("./jev.ts");
// Set once per process so the caps hold across every step of analyze.
setJevBudget(opts.jevCap, (await import("./db.ts")).openDb());
(await import("./codex.ts")).setCodexBudget(opts.codexCap);

try {
  await run();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
