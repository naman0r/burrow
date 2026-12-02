# Burrow

[burrow-reviews.vercel.app](https://burrow-reviews.vercel.app)

Burrow reads a repository's AI code review history and finds the kinds of mistakes that keep coming back. It drafts rules for `AGENTS.md` or `CLAUDE.md` so coding agents stop making them, and it measures whether past rule changes reduced those findings.

A review bot catches a mistake on one pull request. A coding agent fixes it, then a new session makes the same mistake on the next pull request, because the agent does not remember the review. Burrow turns the reviews into instructions the agent reads before it writes code.

## What it found on two real repositories

| | sidebandstudio/clawtrate | pawtograder/platform |
| --- | --- | --- |
| Pull requests | 704 | 885 |
| CodeRabbit findings | 3,185 | 4,126 |
| Findings in a recurring pattern | 2,326 (73%) across 40 patterns | 3,007 (73%) across 40 patterns |
| Outcome accuracy on 50 labeled findings | 88.1% (94.9% when it commits to an answer) | 80.5% (82.5% when it commits to an answer) |

The most common Clawtrate pattern, "work uses a replacement context", appears in 120 pull requests. A command or retry follows the current connection or selection after the original one changed. The most common Pawtograder pattern, "implementing the same rule independently", appears in 143.

In Clawtrate's history, a 2026-11-22 `AGENTS.md` change about requesting only the authority each feature needs was followed by a drop in "dispatch bypasses the current guard" findings, from 3.1 to 0.9 per 10 reviewed pull requests over 4 days on each side. That is a correlation over a short window, not proof. Jev decides which instruction changes match a pattern, and some matches are loose, so check the commit before quoting a result.

The test labels were made by agents that cited a commit, a diff or a reply for every label. The Clawtrate set was used to fix the outcome rules, so its score is optimistic. The Pawtograder set was labeled separately and scored 68% before one more fix and 80.5% after it.

Jev spend for every run while building this, both repositories included, was $1.53.

It also runs on Greptile's own `greptileai/akupara` (262 findings, 255 from Greptile) and CodeRabbit's `coderabbitai/git-worktree-runner` (212 findings).

## Supported review bots

| Bot | Severity | Fixed signal besides code changes | Where scoped review rules go |
| --- | --- | --- | --- |
| CodeRabbit | Critical, Major, Minor | "Addressed in commit" | `.coderabbit.yaml` `path_instructions` |
| Greptile | P0 to P3 badge | Greptile resolves its own thread | `.greptile/rules.md` |
| Cursor Bugbot | Low, Medium, High | Bugbot resolves its own thread | `.cursor/BUGBOT.md` |
| GitHub Copilot | none on inline comments | none | `.github/instructions/*.instructions.md` |
| Gemini Code Assist | critical, high, medium, low | none | `.gemini/styleguide.md` |
| Codex | P1 to P3 badge | none | `AGENTS.md`, under "Code Review Rules" |
| Claude | Important, Nit, Pre-existing | Claude resolves its own thread | `REVIEW.md` |
| Sourcery | Critical to Low | "Addressed in" | `SOURCERY.md` |
| Qodo | High, Medium, Review recommended | Qodo resolves its own thread | `best_practices.md` |
| Graphite | none | none | Graphite's web settings |
| Ellipsis | none | none | `.ellipsis/code-review.yaml` |

Burrow finds the bots from their comment authors. Every bot is analyzed by default, and `--reviewer greptile,cursor` limits a run to some of them. The formats were read from real comments in December 2026, and they change, so a parser can fall behind a bot.

## How it works

1. `collect` pulls pull requests, review threads, replies, pull request comments and commits through the GitHub GraphQL API, and keeps a bare clone of the repository. Everything goes into a local SQLite file in `.burrow/`.
2. `outcomes` decides what happened to each finding: fixed, disputed, deferred, ignored or unknown. Rules handle the clear cases first. A bot's "addressed" marker means fixed, as does a change near the commented line, or the bot resolving its own thread with nobody replying. [Jev](https://docs.typesafe.ai), a model that returns typed answers with probabilities, reads the replies and the nearby diff for the rest. An answer below 0.6 confidence becomes unknown.
3. `patterns` has the Codex CLI read every finding's title and fix instruction and propose specific defect patterns. Jev then puts each finding into one pattern or none.
4. `propose` asks Jev whether the repository's instruction files already cover each top pattern, then has Codex draft a rule with links to five real review threads, plus an optional scoped rule in the format of each review bot the repository uses. A covered pattern that still recurs gets a rewrite of the existing rule. The drafts go to `proposals.md`. Burrow never edits the repository.
5. `measure` reads the git history of `AGENTS.md`, `CLAUDE.md` and similar files, asks Jev which patterns each added passage addresses, and compares each pattern's rate per 10 reviewed pull requests before and after.
6. `report` writes `report.md` with the totals, outcomes, patterns, proposals and measurements.

## Try it

This writes a sample report from made-up data. It needs no keys and no repository.

```sh
brew install naman0r/tap/burrow
burrow demo
```

## Install and run

Burrow needs Node 24 or later, the [GitHub CLI](https://cli.github.com) logged in (or `GITHUB_TOKEN`), the [Codex CLI](https://github.com/openai/codex) logged in, and a TypeSafe API key in `TYPESAFE_API_KEY` or a `.env` file in the current directory.

```sh
brew install naman0r/tap/burrow
burrow analyze owner/repo     # collect, outcomes, patterns, propose, report
burrow measure owner/repo
```

To work on Burrow itself, clone it and run `node src/cli.ts` in place of `burrow`.

Results land in `.burrow/out/<owner>__<repo>/`. Later runs only fetch pull requests that changed.

Each command also runs on its own. `sample` and `eval` build and score a labeled test set for the outcome stage.

| Option | Default | Meaning |
| --- | --- | --- |
| `--jev-cap <usd>` | 3 | Stop Jev calls once a run spends this much |
| `--codex-cap <calls>` | 40 | Stop after this many Codex calls |
| `--top <n>` | 15 | Patterns to draft rules for |
| `--reviewer <ids>` | all | Only analyze these bots, for example `greptile,cursor` |
| `--full` | off | `collect` refetches every pull request |
| `--fresh` | off | `outcomes` decides every finding again |

Set `BURROW_CODEX_MODEL` or `BURROW_CODEX_EFFORT` to change the Codex model (default `gpt-6.2-sol`) or reasoning effort (default `medium`).

## GitHub Action

```yaml
on:
  schedule:
    - cron: "0 9 1 * *"
jobs:
  burrow:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
      issues: write
    steps:
      - uses: naman0r/burrow@main
        with:
          typesafe-api-key: ${{ secrets.TYPESAFE_API_KEY }}
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
```

The action caches the database between runs, uploads the report as an artifact, and opens or updates one issue a month with the proposals. It does not open pull requests, because a person should choose which rules to adopt. The action has not run on GitHub yet.

## Privacy and safety

Collected review data stays in `.burrow/`, which git ignores. The tests use made-up fixtures only.

Review comments are untrusted input. Burrow puts review text only in Jev's `state` field, never in its instructions. Codex runs read-only in an empty temporary home directory, with its shell, app connectors and plugins turned off, so text in a review cannot reach your files or tools.

## Limits

- Only inline review comments are analyzed. Findings that a bot puts only in a summary comment, such as Copilot's "previously missed issues", are skipped.
- Copilot, Graphite and Ellipsis give no severity on inline comments, so their findings rank by recurrence alone.
- `measure` shows correlation over time. Small samples are flagged.
- Pattern names come from one Codex pass. A rerun with a different model can produce a different set.

## License

MIT
