import type { Reviewer } from "./types.ts";

// What the rest of burrow needs to know about each review bot, beyond parsing its comments.
// `logins` are GraphQL logins (no "[bot]" suffix); reviewerOf strips the suffix before matching.
// `instructionFile` is where that bot reads repo-specific review rules (null when rules live in the
// bot's web UI), and `renderInstruction` turns one scoped rule into a snippet for that file.
export type ReviewerInfo = {
  name: string;
  logins: string[];
  configFiles: string[];
  instructionFile: string | null;
  renderInstruction(pathGlob: string, instructions: string): string;
};

const section = (path: string, text: string) => `## \`${path}\`\n\n${text}`;

export const REVIEWERS: Record<Reviewer, ReviewerInfo> = {
  coderabbit: {
    name: "CodeRabbit",
    logins: ["coderabbitai"],
    configFiles: [".coderabbit.yaml"],
    instructionFile: ".coderabbit.yaml",
    renderInstruction: (path, text) =>
      `reviews:\n  path_instructions:\n    - path: "${path}"\n      instructions: |\n${text.split("\n").map((l) => `        ${l}`).join("\n")}`,
  },
  codex: {
    name: "Codex",
    logins: ["chatgpt-codex-connector"],
    configFiles: [],
    instructionFile: "AGENTS.md",
    renderInstruction: (path, text) => `## Code Review Rules\n\n- In \`${path}\`: ${text}`,
  },
  greptile: {
    name: "Greptile",
    logins: ["greptile-apps", "greptile-apps-staging"],
    configFiles: [".greptile/config.json", ".greptile/rules.md", "greptile.json"],
    instructionFile: ".greptile/rules.md",
    renderInstruction: section,
  },
  cursor: {
    name: "Cursor Bugbot",
    logins: ["cursor"],
    configFiles: [".cursor/BUGBOT.md"],
    instructionFile: ".cursor/BUGBOT.md",
    renderInstruction: section,
  },
  gemini: {
    name: "Gemini Code Assist",
    logins: ["gemini-code-assist"],
    configFiles: [".gemini/config.yaml", ".gemini/styleguide.md"],
    instructionFile: ".gemini/styleguide.md",
    renderInstruction: section,
  },
  copilot: {
    name: "Copilot",
    logins: ["copilot-pull-request-reviewer", "Copilot"],
    configFiles: [".github/copilot-instructions.md"],
    // <slug> names one file per rule; the caller picks it.
    instructionFile: ".github/instructions/<slug>.instructions.md",
    renderInstruction: (path, text) => `---\napplyTo: "${path}"\n---\n\n${text}`,
  },
  graphite: {
    name: "Graphite",
    logins: ["graphite-app"],
    configFiles: [],
    instructionFile: null,
    renderInstruction: (path, text) => `Custom rule for files matching ${path}:\n\n${text}`,
  },
  claude: {
    name: "Claude",
    logins: ["claude"],
    configFiles: ["REVIEW.md"],
    instructionFile: "REVIEW.md",
    renderInstruction: section,
  },
  sourcery: {
    name: "Sourcery",
    logins: ["sourcery-ai"],
    configFiles: ["SOURCERY.md", ".sourcery.yaml"],
    instructionFile: "SOURCERY.md",
    renderInstruction: section,
  },
  qodo: {
    name: "Qodo",
    logins: ["qodo-code-review", "qodo-free-for-open-source-projects"],
    configFiles: [".pr_agent.toml", "best_practices.md"],
    instructionFile: "best_practices.md",
    renderInstruction: section,
  },
  ellipsis: {
    name: "Ellipsis",
    logins: ["ellipsis-dev"],
    configFiles: [".ellipsis/code-review.yaml", "ellipsis.yaml"],
    instructionFile: ".ellipsis/code-review.yaml",
    // The rule schema of this file is undocumented, so this is a note to adapt, not valid YAML.
    renderInstruction: section,
  },
};

export function reviewerOf(login: string): Reviewer | null {
  const bare = login.replace(/\[bot\]$/, "");
  for (const [id, r] of Object.entries(REVIEWERS)) if (r.logins.includes(bare)) return id as Reviewer;
  return null;
}

export function reviewerLogins(ids = Object.keys(REVIEWERS) as Reviewer[]): string[] {
  return ids.flatMap((id) => REVIEWERS[id].logins.flatMap((l) => [l, `${l}[bot]`]));
}
