# Neon CLI (`packages/cli`)

## CLI for agents

- `--help` lists every value an enum flag accepts.
- `-y` / `--yes` / `--default` is the non-interactive path. If it cannot decide, the error names the flag (and values) to pass.
- Every command exposes flags for every interactive question so it can run with no TTY.

Coding-agent targeting is `--agent <name>` (repeatable) on `skills`, `plugins`, `mcp`, `init`, `bootstrap`, and `functions new`; detection on `-y` (global config, project folders, and the host CLI), and on `skills --skill` without a TTY; or omit `-y` in a terminal to pick. Standalone plugin, skills, and MCP commands require at least one agent. Interactive init/bootstrap agent pickers can confirm an empty selection to skip that setup step and continue; Custom init selects skills and MCP agents independently. `init` Recommended may install the plugin and skills/MCP in one run when detected agents need both; `bootstrap` still refuses that mix. Interactive Custom init finishes agent setup before project setup, then calls link or `claim create` in process. `--no-link` skips linking without prompting. `link` has no `--agent`. `neon init -y` is Recommended: it sets up the current directory in place, links when authenticated (or signs in first when a detected coding agent runs it on this machine outside CI), and writes `neon.ts` unless `--no-config`: seeded from the branch when init links an existing project without `--services`, else the starter policy. `-y` with `--skill`, MCP flags, `--no-agent-setup`, or `--claimable` is Custom. `--skill` selects skills; MCP flags select skills and MCP. neon.ts flags on `init` are `--config` / `--no-config` / `--services`; `--services realtime` declares the Realtime branch feature. Init suppresses link's own neon.ts offer.

Message prefixes: `ERROR:` only when the command failed (throw), `WARNING:` only when it succeeded but the user must act (`log.warning`). Results, negative answers ("Not signed in"), progress, and next steps go through `log.info`, which prints no prefix. See [CONTRIBUTING.md](./CONTRIBUTING.md#message-prefixes).

Auth guidance: every message that says how to authenticate comes from `src/auth_context.ts` (`signInGuidance`, `signInStartedMessage`, `ciKeyGuidance`, `authFailureMessage`), matched to the environment by `authAudience()`: CI, a remote session (SSH, or Linux without a display, unless `BROWSER` is set), a coding agent or no terminal, or a person at a terminal. `authAudience()` picks wording only; `canSignInUnattended()` is the one check that lets `neon init -y` start a sign-in. Do not write sign-in or API key instructions anywhere else.

Human output (`-o table`, the default) is for a terminal. `-o json` and `-o yaml` are for scripts. Never parse the human format in a script, a test that is checking a machine contract, or an agent workflow that needs a field.

## Parent commands

A command that only groups subcommands prints its own help and exits 0 when run
without a subcommand, at any depth (`neon snapshots`, `neon config add`). Do not
add `demandCommand`, a required `<sub-command>` positional, or a `demandOption` to a
parent; put required options on the subcommands that need them. The help middleware
in `src/index.ts` handles the bare invocation after yargs validation. Top-level commands that
perform an action of their own belong in `NO_SUBCOMMANDS_VERBS` and keep that action.

A yargs usage error (missing required option or positional, unknown subcommand,
invalid `choices` value) prints the failing command's help to stderr, then the
`ERROR:` line, and exits 1. Errors a handler or `coerce` throws print only the error.

## `-o table`

Implemented in `src/writer.ts` and `src/human_table.ts`. Every list and get goes through `writer`. Do not draw a table in a command.

- No box-drawing characters (`┌─┬┐│└┘`).
- A list (array) is space-padded columns with a two-space gutter and a Title Case header. Every present field is printed at full width on one line per row. A TTY that is too narrow wraps that line; widening it unwraps it. Do not drop, shrink, or stack list columns to fit.
- A single object is stacked `Label  value` lines, one field per line.
- A one-column list stays one column. Do not truncate those values, or stacked `Label  value` values (connection URIs and `--extended` host/password have to stay copyable).
- Unknown width (a pipe, a test stream, no `columns`) is the same list layout. Width is used only to shrink stacked labels.
- Width, in order: the `columns` argument on `writer` (tests), then `out.columns` when that stream has one, then `COLUMNS` and only when `out` is `process.stdout`. Never read `process.stdout.columns` for a different stream.
- Flatten every cell to one line before layout, including `renderColumns` output. Arrays join with `, `; objects are compact JSON.
- Title and `emptyMessage` are not rows. The API-key secret is `writer.text`, not a cell — it stays one selectable line, even if that line is longer than the TTY.

`src/psql/print` emulates psql. `src/help.ts` is the yargs help renderer. Leave both alone.

## Performance budgets

`src/perf_budget.test.ts` runs fixed scenarios (`scripts/perf/scenarios.ts`) through the published entry `dist/cli.js` and compares two exact counts with `perf-budgets.json`:

- **Modules loaded.** Startup time is dominated by how many modules Node loads, not by the code that runs. A failure lists what grew, each with its import chain from `dist/cli.js`. The usual cause is a static import on the startup path of commands that never use it; move the import to where it is used (`await import()` inside the handler).
- **Neon API requests**, per `METHOD /path`, against the `mocks/main` server with analytics off. A failure lists the request that was added or repeated. Each one is a round trip to console.neon.tech for every user of the command.

Fix and verify:

```bash
pnpm --filter neon test:perf                        # rebuilds neon and its workspace deps, then checks
PERF_BUDGETS_UPDATE=1 pnpm --filter neon test:perf  # accept new counts; commit perf-budgets.json
```

Raise a budget only when the command needs the new module or request, and say why in the PR. When a change lowers a count, the test prints a note; lower the budget in the same PR so the improvement can't silently regress. The test needs Node >= 22.15 (`module.registerHooks`); the CLI itself still runs on 20.19.

Wall time varies between machines, so no test compares it with a fixed number. To compare two builds on one machine, or to find a slowdown that adds no modules or requests (added computation, sync I/O):

```bash
pnpm --filter neon perf                                   # median/p90 of the offline scenarios
pnpm --filter neon perf --cli /abs/base/dist/cli.js --cli /abs/head/dist/cli.js            # interleaved A/B
pnpm --filter neon perf --cli /abs/base/dist/cli.js --cli /abs/head/dist/cli.js --profile  # CPU self time by module, largest change first
```

`--cli` paths must be absolute. Pass a scenario as `--scenario=--help`.

On a PR that touches the CLI or what it bundles, the `CLI performance` workflow (`.github/workflows/cli-perf.yml`) builds the PR and its merge base on one runner and times both. The Report step's log and the job summary carry a table per scenario, the result, and the commands to reproduce and verify locally; when a scenario is slower than the threshold, the Report step's log also carries its CPU profile delta. It fails the PR when a scenario's median is more than 15ms and more than 1.5% slower than the base; on that runner group identical builds differ by at most 8ms. When it fails, follow the steps it prints.

## Reusing another command's behavior

A command reused by another flow (`init`, `bootstrap`) exposes a typed, in-process
operation function — `installPlugins`, `installSkills`, `setupNeonMcp`, `pull` — that
takes explicit options (including a `cwd` override when it reads or writes project
files) and returns a result without calling `writer`. The command's own `handler` is a
thin wrapper: parse argv into that options shape, call the operation, render the result,
record command telemetry.

Never reuse a command by re-executing the `neon` binary as a child process
(`child_process.spawn`) to invoke it as a subcommand. `init`/`bootstrap` used to spawn
`neon plugins` / `neon skills` / `neon mcp` / `neon env pull` this way; it paid a full
CLI boot (module load, yargs setup, another agent-detection pass) per step and gave the
parent no way to show progress until the child's own output arrived. Call the operation
function directly instead — see `commands/link.ts`'s `finalizeLink` calling
`autoPullEnvAfterPin` -> `commands/env.ts`'s `pull` (with `EnvPullProps.cwd`), and
`init/tooling.ts`'s `runToolingSteps` calling `installPlugins`/`installSkills`/
`setupNeonMcp` directly for the plugins/skills/mcp steps. `init/auth.ts` has the pattern
for a step that needs its own Neon auth resolution (mcp, env pull): construct a props
object with `_` set to the command it's standing in for, call `ensureAuth` on it, same as
`init/link.ts`'s `runAuthenticatedLink` already does for `link`.

External executables — `npx`, package managers, git, the skills/plugins CLIs — stay
subprocesses. This is about not re-entering our own CLI.

<!-- BEGIN @tanstack/oracles (template 4) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each test file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: start it in the background with output to a log at a
  path of its own (never a fixed path under `/tmp`), and read the new lines
  every few seconds, acting on a failure first. Stop a
  run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to the owned code that no law
  notices. There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `packages/cli/node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `packages/cli/node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `packages/cli/node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `packages/cli/node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- Lint each oracle file and each changed production file after you edit it
  (`pnpm --filter neon lint:oracles` for the oracle rules, `pnpm lint:ci` for
  Biome). Fix every report. Do not disable a rule.
- Typecheck each oracle file after you edit it (Vitest strips types without
  checking them): `pnpm --filter neon exec tsc -p tsconfig.oracles.json`.
- Oracle files: `packages/cli/tests/oracles/**/*.oracle.ts`. Gap check, from `packages/cli`: `pnpm exec oracle-gaps --package . --source src/env_file.ts,src/functions/template_config.ts,src/functions/scaffold.ts,src/utils/config_diff.ts,src/commands/checkout.ts,src/context.ts,src/commands/dev.ts,src/dev/functions.ts,src/config_template.ts,src/env_services.ts,src/commands/env_output.ts --config vitest.oracle.config.ts --seed 1`.

<!-- END @tanstack/oracles -->
