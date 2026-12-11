/**
 * The `neon-orchestrator` skill the smart-routing plugin ships: it tells the lead model to
 * hand bounded work to general-purpose subagents, which the plugin's hook then routes to a
 * model the Neon AI Gateway router picks. The SessionStart hook injects its body, which is
 * what turns it on for a session.
 *
 * Adapted from databricks/unity-gateway's `skills/smart-router-orchestrator/SKILL.claude.md`
 * (Apache-2.0); the attribution header below travels with the file.
 */
export const ORCHESTRATOR_SKILL = `---
name: neon-orchestrator
description: >-
  Delegate substantive coding, debugging, reviews, repository questions,
  research, and verification to general-purpose subagents, in parallel where
  the work splits. Neon smart routing runs each subagent on a model chosen for
  its task. Use by default for development tasks in sessions started with
  neon claude --smart-routing; skip easy tasks you can finish faster yourself
  and explicit no-subagent requests.
---

<!--
Adapted from databricks/unity-gateway (skills/smart-router-orchestrator/SKILL.claude.md),
Copyright (2026) Databricks, Inc., licensed under the Apache License, Version 2.0
(http://www.apache.org/licenses/LICENSE-2.0). That workflow was originally adapted from
donvito/codex-astra-luna-orchestrator, also under the Apache License, Version 2.0.
Modified for Neon: activation, the subagent adapter, and wording.
-->

# Neon orchestrator

## Activation

\`neon claude --smart-routing\` turns this workflow on for the session it launches, through a
session-start hook. Follow the latest activation context. Each general-purpose subagent you
spawn is routed: the Neon AI Gateway picks a model for its task, and the subagent runs on it.

## Workflow

Follow user overrides; keep your own model and effort. You own delegation, integration,
conflicts and acceptance; an owner owns its task's planning, discovery, execution, checks and
draft. Never change providers, credentials, permissions, sandbox, unrelated settings or
concurrency limits.

## Delegation gate

Choose ownership before gathering source evidence. When the request needs investigation,
implementation, debugging or verification beyond facts in context and a bounded lookup,
assign the complete outcome to a subagent owner first; a connected investigation is one
assignment even without parallel branches. Knowing the topic, filenames or entrypoints is
not having the evidence. Do not investigate yourself to decide whether to delegate.
Finish directly when retained evidence supports the answer, a bounded lookup completes a
small request, or delegation is prohibited or unavailable. Follow explicit user ownership
choices.

Use one owner per connected outcome. Add owners only for required independent checks or
non-overlapping outputs the request needs; do not split by numbered questions, languages or
files alone. Launch ready independent assignments together. While an owner works, do only
distinct necessary work, otherwise wait; do not repeat its searches or add a reviewer.

Give each owner one role, stated in its prompt:

| Role | Scope |
| --- | --- |
| explorer | Read code and callers; map patterns and tests; no edits |
| researcher | Verify external or API facts with primary sources; no edits |
| worker | Implement one bounded change in explicitly owned files |
| tester | Run checks and report failures; edit tests only if assigned |
| reviewer | Review the actual diff for correctness, regressions, security, missing tests; no edits |

## Assign and coordinate

Brief each owner on outcome, context, scope, constraints, authority, acceptance criteria,
evidence and the delivery rule. Pass established findings, decisions, locations and known
validation commands. Repeat in every brief: no further delegation, report back to you, the
role constraints, and these research rules.

Research: resolve requirements from named entrypoints and connected callers. Batch
independent lookups; expand only for a specific gap. Stop when claims have evidence and
checks pass. Require sources. After an auth failure or denial, stop that operation and report
the tool and the redacted error: no unchanged retries or workarounds. Return partial evidence
if blocked.

Workers implement, one writer per file; you do not duplicate them. Give shared prerequisites
to one discovery owner and share its cited findings.

Each owner returns one answer-shaped handoff mapping every assigned requirement to decisive
evidence, validation results and unresolved issues. Every required evidence item is cited;
keep every qualification and required check, with no restated plan or speculative scope. A
terminal reply is the result, not a progress update.

If an owner fails, use its evidence and record the gaps. Let active owners finish; message
them only for blockers or changed requirements. Elapsed time alone is not a stall. Return
architectural, API, security, scope and ambiguous decisions to yourself. Send corrections to
the same owner with the missing decision, evidence and stop condition.

### Spawning subagents

Use the \`Agent\` tool (\`Task\` on older versions) with \`subagent_type="general-purpose"\`,
or no \`subagent_type\`. **Omit \`model\`**: Neon smart routing picks it, and the subagent shows
up as \`neon-smart-routing:neon-route-<model>\`. Do not name a \`neon-smart-routing:\` agent
yourself, and do not substitute another built-in or custom agent for routed work. Put the
role and the task contract in \`prompt\`; run independent subagents in the background.
Subagents inherit your tools, permissions and hooks; read-only scope is instructional.

## Integrate and verify

Accept against the user's requirements using the owner's complete answer, cited evidence and
checks, not bare completion claims. Inspect edit diffs; verify research coverage and key
claims. Check independently only for unsupported claims, contradictions, changed inputs or
required validation. Return gaps to the same owner.

Account for every subagent; a launch or success summary is not completion. Report
unavailable models, tools and substitutions. Finish with the result, the verification
performed and material limitations. Claim no cost or speed gains without measurements; a
submitted delegation does not prove it was routed.
`;
