# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

Szumrak is the **engine** of an autonomous agent. It runs the Claude Agent SDK against a
**separate target repository** (mounted at `WORKSPACE_PATH`, default `/workspace`), lets the
model make edits, then commits/pushes and opens a labelled PR — unless `DRY_RUN=true`, which
leaves changes on disk only. A third, read-only mode (`MODE=ask`) answers a question about the
target repository instead, with no commit/push/PR anywhere in that path — see `Mode.ASK` below.

The critical distinction to hold in mind: **this repo never operates on itself.** It is a tool
that acts on some other repo. `src/` is the engine; `target-repo-templates/` are files meant to
be copied *into the target repo* (its `CLAUDE.md`, `.szumrak/config.json`,
`.github/workflows/szumrak-worker.yml`, `.github/workflows/szumrak-holmes.yml`,
`.github/workflows/szumrak-skill-workflow.yml`, an example `.szumrak/skill-workflows/*.json`
manifest), not consumed here. Each template workflow is a thin trigger wrapper around a
same-named reusable workflow hosted in this repo's own `.github/workflows/_worker-run.yml` /
`_worker-review-followup.yml` / `_holmes.yml` / `_skill-workflow.yml` — the target repo's copy only wires up the
`if:`/`with:` trigger and pins a `uses: JanSzewczyk/szumrak/.github/workflows/_*.yml@<ref>`
version; the actual job body (checkout, engine-ref resolution, Docker build/run, log upload)
lives here and updates for every target repo automatically when pinned to `@main`.

Deployment model is "Option A" (see Notion): Szumrak stays a separate repo and is built locally
from source (`docker build`) inside the target repo's CI, rather than published as an image.

## Commands

```bash
npm start           # tsx src/index.ts — runs the agent (no compile step)
npm run typecheck   # tsc --noEmit (tsconfig is noEmit; Bundler resolution, extensionless imports)
npm test            # vitest run — unit tests for src/**/*.test.ts
npm run build       # docker build -t szumrak -f docker/Dockerfile . — the CI "build" check
npm run dev:run     # docker run against $TARGET_REPO_PATH mounted at /workspace (DRY_RUN on) — local only
npm run biome:check # Biome lint+format check (biome:fix to autofix)
npm run knip        # Knip — unused files/exports/deps (config: knip.config.ts)
```

`build` (not `dev:build`) on purpose: it is meant to run in the GH Actions PR-checks workflow, not
just locally — the image is this repo's only build artifact (no `tsc` compile step exists).
`dev:run` stays `dev:`-prefixed since it mounts `$TARGET_REPO_PATH` and is local-only.

There is **no compile/build step for the source itself**: the TypeScript is run directly via
**tsx** (locally and in Docker), so there is no `dist/`. `tsc` is typecheck-only (`noEmit`). There
**is** a Vitest suite (`src/**/*.test.ts`, run via `npm test`) — verification for a change is
`npm run typecheck && npm test && npm run biome:check && npm run knip`. Tests set `SKIP_ENV_VALIDATION=true`
(`vitest.config.ts`) so modules that import `env` don't need every required var set or risk the
fail-fast `process.exit(1)` in `env.ts`. Lint/format is **Biome** — it strips `.js` extensions from
relative imports, which is why the tsconfig uses `module: "ESNext"` + `moduleResolution: "Bundler"`;
do not reintroduce NodeNext or `.js` import extensions (they fight Biome and break the build).

Running the agent locally (Level 1, fastest loop — see README for Levels 2/3):

```bash
WORKSPACE_PATH=/path/to/target-repo TASK="..." DRY_RUN=true ANTHROPIC_API_KEY=sk-ant-... npm start
```

## Execution flow

`src/` is organized by concern, not as a flat bag of files:
- **`src/types/`** holds types/enums shared across layers — e.g. `types/mode.ts` defines the
  `Mode` const enum (`Mode.RUNNER` / `Mode.REVIEW_FOLLOWUP`) that `MODE` is validated against
  everywhere, the single source of truth for that value (never a raw string literal). It lives
  outside `flows/` on purpose: `platform/env.ts` needs it too, and `platform/` importing from
  `flows/` would invert the intended dependency direction (flows depend on platform, not the
  other way round).
- **`src/flows/`** — one folder per orchestration flow. `flows/registry.ts` exports
  `flowRegistry: Record<Mode, (ctx) => Promise<FlowResult>>`, the only place `index.ts` dispatches
  through; because it's typed as `Record<Mode, ...>`, adding a value to `Mode` without a matching
  registry entry is a compile error. `types/flow-result.ts` holds the shared `FlowResult` contract
  (`{ succeeded: boolean }`) every flow returns.
- **`src/agent/`** and **`src/github/`** are reusable building blocks every flow composes — the
  Claude Agent SDK wrapper and the git/GitHub integration, respectively — not flow-specific logic.
- **`src/platform/`** is cross-cutting infra with no flow or GitHub awareness: env validation,
  JSONL logging, CI step summaries.

`src/index.ts` (entrypoint, reads env) branches on `MODE`:
- **`Mode.RUNNER`** (`MODE=runner`, default) — `flows/runner/run-runner-flow.ts`:
  `runAgent(task)` → on success, a final verify gate (re-runs the target repo's `verify` commands
  from `.szumrak/config.json` via `agent/verify.ts` — the flow fails without opening a PR, and a
  DRY_RUN reports failure too) → not `DRY_RUN`, `commitAndOpenPR(...)`.
- **`Mode.REVIEW_FOLLOWUP`** (`MODE=review-followup`) — `flows/review-followup/run-review-followup-flow.ts`:
  `runReviewFollowUp(owner, repo, PR_NUMBER, REVIEW_FEEDBACK)`. Addresses code-review feedback on
  an *existing* PR's branch instead of opening a new one: reads the round count off a
  `review-round-N` PR label (hard cap `MAX_REVIEW_ROUNDS = 3`, defined in
  `flows/review-followup/review-rounds.ts` alongside the round-label and original-task-parsing
  helpers; past the cap it writes a warning `writeStepSummary` and stops without touching the
  agent), `checkoutExistingBranch`s the PR's head ref *before* calling `runAgent` (the agent must
  see the branch's current state, not `main`), builds the prompt from the original task (parsed
  back out of the PR body via `Task:\n<task>\n\nGenerated automatically by Szumrak.`),
  `changedFilesWithContent()`, and the review feedback text, then `pushFollowUpCommit`s straight to
  that branch (no new branch, no new PR — GitHub updates the existing PR when a commit lands on its
  branch) and bumps the round label. `TASK` is not required in this mode; `PR_NUMBER` +
  `REVIEW_FEEDBACK` are, instead.
- **`Mode.ASK`** (`MODE=ask`) — `flows/ask/run-ask-flow.ts`: `runAgent(question, { readOnly: true
  })` → on success, `writeStepSummary(result.finalMessage, "✅")`; on failure, logs
  `agent_run_failed` and writes a truncated failure summary. Never calls `commitAndOpenPR` or
  touches `github/` at all — the whole flow is `agent/run-agent.ts` + `platform/logging.ts` +
  `platform/summary.ts`, independent of the runner flow's verify/PR gate. `TASK` is not required
  in this mode; `QUESTION` (max 1000 chars) is, instead. `readOnly: true` makes `run-agent.ts`
  force `permissionMode: "default"` (not `acceptEdits`), restrict tools to
  `READ_ONLY_ALLOWED_TOOLS` (Read/Grep/Glob — no Bash, no edits), skip loading the target repo's
  `.szumrak/config.json` permissions/verify entirely, and append `agent/ask-instructions.ts`'s
  `ASK_MODE_INSTRUCTIONS` to the system prompt instead of `COMMIT_METADATA_INSTRUCTIONS` (there is
  nothing to commit in a read-only session). Those instructions also encode the answer contract at
  the prompt level — decline plainly if the question isn't about this repo, cite every claim as
  `file_path:line_number`, quote exact code verbatim rather than reconstructing it from memory —
  since none of that is something Szumrak's own code can enforce deterministically. In CI this mode
  is invoked only through the separate `szumrak-holmes.yml` template / `_holmes.yml` reusable
  workflow (see above), never through `szumrak-worker.yml`.
- **`Mode.SKILL_WORKFLOW`** (`MODE=skill-workflow`) — `flows/skill-workflow/run-skill-workflow-flow.ts`:
  runs a skill that lives in the target repo end to end, driven by the target repo's manifest
  `.szumrak/skill-workflows/<SKILL_WORKFLOW>.json` (loaded by `flows/skill-workflow/manifest.ts`
  against the strict Zod schema in `manifest-schema.ts`, which composes the input and MCP entry
  schemas owned by `inputs.ts` / `mcp-servers.ts`; `{{inputs.x}}` args syntax lives in
  `skill-args.ts`, the flow's `SkillWorkflowConfigError`/`SkillWorkflowSetupError` in `errors.ts`). The *whole process* belongs to the target repo's skill — including whether it
  branches, commits, opens a PR or produces nothing outside the session. Szumrak is purely the
  orchestrator: it never commits, opens/labels PRs, runs `verify` or dedups in this flow, and the
  flow has no relation to review-followup. It prepares the environment the manifest declares and
  reports the outcome: validate `SKILL_WORKFLOW_INPUTS` against the manifest's `inputs`
  (`inputs.ts`) and `SKILL_WORKFLOW_SECRETS` against its `secrets` (every value
  `registerSecretValues`'d for log redaction) → check the entry skill's `SKILL.md` exists →
  resolve `mcpServers` (each entry inline, or `".mcp.json"` to take it from the repo's
  `.mcp.json` — never a user's global MCP config), expanding `${VAR}` from declared secrets only
  (`mcp-servers.ts`) → run the manifest's `setup` shell commands (`setup.ts`, installs CLIs;
  allowlisted env, no secrets, no input interpolation) → only if the manifest declares
  `github.permissions`, mint a repo- and permission-scoped installation token for the agent
  (`createScopedInstallationToken`, exported as `GH_TOKEN`/`GITHUB_TOKEN`, set on the git remote
  with `contents: write`) → `runAgent` with a per-run profile (`systemPromptAppend` from
  `instructions.ts`, model/turn/duration/budget limits, `agentEnv` secrets, merged permissions
  plus Szumrak's own deny list, skills with the entry skill added, `mcpServers` in strict mode,
  and a JSON-schema `outputFormat`) → parse the structured result (`completed`/`blocked` +
  summary) into the step summary. In CI it runs only through the `szumrak-skill-workflow.yml` template / `_skill-workflow.yml`
  reusable workflow, which checks out the **default branch** and forwards only the manifest's
  declared secrets (from `secrets: inherit`) as `SKILL_WORKFLOW_SECRETS`.

- **`agent/run-agent.ts`** wraps the SDK `query()` stream. `permissionMode: "acceptEdits"`,
  `maxTurns` from `env`. It walks the message stream: assistant tool-use/text blocks live under
  `message.message.content`; the final outcome is a `type: "result"` message where success is
  `subtype === "success" && !is_error` and the summary text is `message.result`. A wall-clock
  guard throws past `maxDurationMs`. `includeHookEvents: true` surfaces the target repo's own
  settings.json hooks (PostToolUse formatters/linters, etc. — see the `settingSources` invariant)
  as `hook_started`/`hook_progress`/`hook_response` system messages; a dedicated branch logs each
  as a `hook_event` (name, event, stdout/stderr, outcome) so their execution is visible in
  `agent-run.jsonl` instead of running silently in the SDK subprocess. Szumrak registers no SDK
  `hooks` of its own.
- **`agent/agent-auth.ts`** (`resolveAgentAuth`) picks exactly one Claude credential for the SDK
  subprocess: `CLAUDE_CODE_OAUTH_TOKEN` (subscription, from `claude setup-token`) wins over
  `ANTHROPIC_API_KEY`. `run-agent.ts` passes its `subprocessEnv` as the SDK `env` option, which
  *replaces* the subprocess environment — so it's built from an **allowlist** of `process.env`
  (PATH/HOME/locale/proxy/CA basics, `PASSTHROUGH_VARS`) plus only the winning credential, never a
  spread: the agent can print its own env through Bash, and Szumrak's process holds
  `GH_APP_PRIVATE_KEY`, skill workflow secrets and untrusted `TASK` text. Anything else a run needs
  is added explicitly via `RunAgentOptions.env`. The chosen method is logged as `authMethod` on
  `agent_start`; `platform/env.ts` fails fast when neither is set.
- **`agent/agent-config.ts`** loads `<WORKSPACE_PATH>/.szumrak/config.json`, the target
  repo's opt-in agent configuration. All of Szumrak's own target-repo configuration lives under
  `.szumrak/` (this file plus `.szumrak/skill-workflows/`); the older `.claude/agent-config.json`,
  `.claude/szumrak/` and permissions-only `.claude/agent-permissions.json` locations are no longer
  read — there is deliberately no fallback. Only files Claude Code itself reads (`.claude/skills/`,
  `.claude/settings.json`, `.mcp.json`) stay under `.claude/`/repo root.
  Three fields, all optional: `permissions.allow`/`permissions.deny` → SDK
  `allowedTools`/`disallowedTools`; `skills` (`"all"` or a name whitelist) → the SDK `skills`
  option, exposing the target repo's `.claude/skills/` to the agent, which then invokes them
  autonomously off each SKILL.md's name/description; `verify` (e.g. `["npm run typecheck"]`) →
  the quality-gate commands below. This file is deliberately **separate from** the target repo's
  own `.claude/settings.json`: agent-specific *permissions/skills/verify* are declared here, so
  they don't leak into (or out of) a human's interactive session. `settings.json` is still loaded
  (via `settingSources: ['project']`, for its hooks and skill discovery — see that invariant), but
  it's not where the agent's tool restrictions come from. A missing or invalid config file just
  means "no extra restriction beyond `acceptEdits`, no skills, no verify" — it never throws.
- **`agent/verify.ts`** (`runVerifyCommands`) runs the config's `verify` commands in the
  workspace via `execFileSync` argument arrays (whitespace-split, no shell — so no pipes/quoting
  in `verify` entries; shell logic belongs in the target repo's package.json scripts) and
  aggregates every failure into one report. Consumed by the runner flow's final gate only (see
  above) — a post-run check, not a mid-session hook: quality control *during* the agent's run is
  entirely the target repo's own settings.json hooks (loaded via `settingSources: ['project']`),
  not a Szumrak-side mechanism.
- **`agent/commit-metadata.ts`** has the agent end its final response with a fenced ` ```commit `
  block (Conventional Commits type/scope/subject/branch), appended to `run-agent.ts`'s system
  prompt via `COMMIT_METADATA_INSTRUCTIONS`. `parseCommitMetadata()` extracts it (with a fallback
  for the model collapsing `type:`/`subject:` onto one line) and `run-agent.ts` strips it from the
  human-facing `finalMessage`. This exists so the target repo's semantic-release parses a real
  commit type, not an always-`chore` placeholder.
- **`github/pull-requests.ts`** does branch → commit → push → PR create (via the Octokit client
  from `github/client.ts`) → add `ai-generated` label. In runner/review-followup the agent itself
  never runs git; all git/PR work happens here, in Node, *after* the run. The skill-workflow flow
  never uses this module: there the target repo's skill does any git/PR work itself with a
  scoped token (see `Mode.SKILL_WORKFLOW` above). Branch name and commit message are driven by the
  agent's own self-reported `CommitMetadata` (type/scope/subject/branch) when present — see above —
  falling back to `chore(agent): <task text>` when it's missing or unparsable.
- **`github/repo.ts`** exports `parseRepo` (shared `REPO` → `{owner, repo}` split, used by
  `index.ts`/`dedup.ts`/`pull-requests.ts` too).
- **`github/git-operations.ts`** holds the low-level git primitives: the `git()` `execFileSync`
  wrapper, `configureGitRemoteAuth`, and the review-followup-only trio `checkoutExistingBranch`/
  `changedFilesWithContent`/`pushFollowUpCommit`. `configureGitRemoteAuth`/`checkoutExistingBranch`/
  `commitAndOpenPR` (in `pull-requests.ts`) are `async` because embedding a fresh token in the git
  remote URL requires awaiting `getInstallationToken()` first — see below.
- **`github/client.ts`** authenticates as a **GitHub App** (`szumrak-bot`, via `@octokit/auth-app`),
  not a personal PAT — this is what makes PRs show `szumrak-bot[bot]` as author instead of whoever
  owns the token. `octokit` is constructed with `authStrategy: createAppAuth`, which transparently
  handles the JWT → installation token exchange and refresh on every request; no manual token
  lifecycle code needed for API calls. `getInstallationToken()` is a second, separate
  `createAppAuth` instance that returns the raw token string — needed because `git push` embeds the
  token directly in the remote URL, which Octokit's internal auth strategy doesn't expose.
  `createScopedInstallationToken(repo, permissions)` mints the *agent's* token for skill
  workflows: narrowed by GitHub to the one repo and the manifest's permissions, one-hour lifetime.
  The unscoped installation token and the App key must never reach the agent.
- **`platform/env.ts`** is the single source of validated configuration: `@t3-oss/env-core` + Zod
  parse `process.env` at import time (`emptyStringAsUndefined: true` so Docker/CI empty vars fall
  back to defaults). Invalid config prints a readable list and `process.exit(1)` before the agent
  runs, so a bad env never wastes an API turn. Import `env` from here — there is no `config.ts`.
- **`platform/target-repo-layout.ts`** (`TargetRepoPath`, `skillFilePath`,
  `skillWorkflowManifestPath`) is the single source of every path Szumrak reads or protects in the
  target repo (`.szumrak/` with `config.json` and `skill-workflows/`, `.claude/settings.json`,
  `.claude/skills/`, `.mcp.json`), always `/`-separated so the same string works in `join()`, SDK permission rules and
  prompt text. Never hardcode those paths elsewhere: the skill-workflow deny list is built from
  them, so a path that drifted from its loader would stop being protected without any error.
- **`platform/logging.ts`** configures LogTape (`configureLogging()`, called once by `index.ts`): every
  record goes to stdout and to `<WORKSPACE_PATH>/agent-run.jsonl` (uploaded as a CI artifact) as
  `{ ts, level, logger, event, ...data }` — see the secret-redaction invariant below. A module logs
  through `const log = getLogger(["szumrak", "<folder>", "<module>"])`: the event name is the message
  (`log.warn("agent_config_invalid", { path, error })`), a caught error goes in `error` as is. In unit
  tests LogTape is unconfigured and silent, so don't mock it; a test that asserts on logs uses
  `recordLogs()` from `src/test/record-logs.ts`.
- **`platform/summary.ts`** (`writeStepSummary`) writes failure-only lines to `GITHUB_STEP_SUMMARY`
  when set, so a failed run is visible on the target repo's GH Actions job summary page without an
  `issue_comment` trigger to post a PR/issue comment against (see Notion page 14 vs. the current
  `workflow_dispatch`-only trigger). Success stays a silent `ai-generated` PR + label.

Config is entirely env-var driven and validated in `platform/env.ts`: `TASK` (required only for
`MODE=runner`), `MODE` (`runner` default | `review-followup` | `ask` | `skill-workflow`, backed by
`types/mode.ts`'s `Mode` enum), `PR_NUMBER`/`REVIEW_FEEDBACK` (required only for
`MODE=review-followup`), `QUESTION` (required only for `MODE=ask`, max 1000 chars),
`SKILL_WORKFLOW` (slug, required only for `MODE=skill-workflow`) / `SKILL_WORKFLOW_INPUTS` (JSON,
default `{}`) / `SKILL_WORKFLOW_SECRETS` (JSON of the manifest's declared secrets), `WORKSPACE_PATH`,
`REPO` (`owner/repo`), `GH_APP_ID`/`GH_APP_PRIVATE_KEY`/`GH_APP_INSTALLATION_ID` (GitHub App
credentials — see below), `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` (at least one
required, the OAuth token wins — see `agent/agent-auth.ts`), `DRY_RUN`, `AGENT_MODEL`, `MAX_TURNS`,
`MAX_DURATION_MS`, `AGENT_LOG_PATH`, `TARGET_REPO_PATH` (local-only, used by `dev:run`),
`GITHUB_STEP_SUMMARY` (read by `platform/summary.ts`). See README table and `.env.example`.
`REPO`/the App credentials are optional in the schema but required for real (non-`DRY_RUN`) runs —
`index.ts` guards that upfront, alongside the `MODE`-specific requirements above.

## Invariants — do not regress these

- **SDK typings are ground truth, not the online docs.** Verify the Claude Agent SDK API against
  `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` before changing `agent/run-agent.ts`. The
  public docs summary has been wrong about message/result shapes (e.g. claiming flat
  `message.content` or a `status` field — neither exists in the installed version).
- **Exactly one Claude credential reaches the SDK subprocess, and `CLAUDE_CODE_OAUTH_TOKEN` wins.**
  `agent/agent-auth.ts` passes only the winning variable in the `env` given to `query()`. Don't drop
  the `env` option (the subprocess would inherit both, and Claude Code prefers the API key) and don't
  log either value — only `authMethod`.
- **The agent's environment is an allowlist, never a `process.env` spread.** `agent-auth.ts`'s
  `PASSTHROUGH_VARS` plus explicit `RunAgentOptions.env` additions are all the agent (and every
  Bash command/hook it runs) can see. Never pass `GH_APP_*`, the unscoped installation token,
  `SKILL_WORKFLOW_SECRETS`, or a secret not listed in a manifest's `agentEnv` into it.
- **Skill workflow config can't be changed by the run it configures.** The manifest and
  `.szumrak/config.json` come from the default branch (`_skill-workflow.yml` checks it out), the flow
  always denies `Edit`/`Write` on `.szumrak/**` (which holds both), and MCP
  `${VAR}` expansion reads declared secrets only — never the host environment.
- **`github/git-operations.ts` uses `execFileSync` with an argument array on purpose — never
  `execSync` on an interpolated string.** `TASK` is untrusted input (in CI it comes from a GitHub
  comment body), so string interpolation into a shell command is a command-injection vector.
- **Skills are target-repo-opt-in only — Szumrak itself defines none.** The SDK `skills` option
  is passed through verbatim from the target repo's `.szumrak/config.json` (`"all"` or a name list)
  and omitted entirely when the repo doesn't opt in; skill content lives in the target repo's
  `.claude/skills/`, never in this repo. Don't add szumrak-side skill definitions or validation.
- **`settingSources: ['project']` — and only `'project'` — stays.** This one value is what makes
  the SDK discover the target repo's `.claude/skills/`; without it the `skills` option is inert (it
  filters discovered skills rather than discovering them, so every `Skill` call fails with "Unknown
  skill" — verified live: `['project']` launches `clerk-nextjs-patterns`, `[]` returns
  `Unknown skill`). `'project'` is not separable from that discovery: it also loads the repo's
  CLAUDE.md (so `run-agent.ts` no longer reads it manually) **and** its `settings.json` wholesale —
  the repo's hooks (per-edit formatters/linters) and MCP-autostart flags run under the agent. That
  breadth is the accepted trade-off: the target repo owns those committed files and opts into them.
  Never add `'user'`/`'local'` (a developer's machine-local settings must not steer an unattended CI
  run).
- **Szumrak registers no SDK `hooks` of its own — quality control during a run is entirely the
  target repo's own settings.json hooks (loaded via `settingSources: ['project']` above).** There
  used to be a programmatic Stop hook here that re-ran `verify` mid-session; it was removed by
  design so the agent uses the project's own tooling instead of a parallel Szumrak-side mechanism.
  `agent/verify.ts` still exists and is still run — but only once, as the runner flow's post-run
  gate (see above), not as an SDK hook. `includeHookEvents: true` makes the target repo's hooks
  observable in `agent-run.jsonl` (see `agent/run-agent.ts` above) since they'd otherwise run
  silently in the SDK subprocess. Don't reintroduce a Szumrak-side `hooks` option on `query()`.
- **`platform/logging.ts` redacts secret patterns and truncates long strings before anything is
  written.** `agent-run.jsonl` is uploaded as a CI artifact readable by anyone with repo/Actions
  access, so `sanitizeValue()` (regexes for `sk-ant-`, `AKIA`, `ghp_`/`github_pat_`, Google/Slack
  keys, PEM blocks; 500-char truncation) runs on every logged value. Don't bypass the LogTape
  logger with a raw `console.log`/`appendFileSync` for tool inputs/outputs, and don't remove this when touching
  the logger — it's the only thing standing between a hardcoded key the agent reads and a
  public-ish CI artifact.
- **Every env var is read through `env` from `platform/env.ts` — never `process.env.X` directly in
  application code.** Add new vars to the Zod schema in `platform/env.ts` first (with a
  `.describe()`), then import `env` wherever it's needed. This is what makes a missing/malformed
  var fail fast with a readable message before the agent runs, instead of surfacing as an obscure
  `undefined` deep in a run. Exceptions: `vitest.config.ts` (bootstraps env before `platform/env.ts`
  is ever imported) and test files (`*.test.ts`) setting `process.env` to simulate config for the
  module under test.
- **`Mode` (`types/mode.ts`) is the single source of truth for the `MODE` value — never compare
  `env.MODE` against a raw string literal.** `platform/env.ts`'s Zod schema, `index.ts`'s dispatch,
  and `flows/registry.ts` all read/compare through `Mode.RUNNER`/`Mode.SKILL_WORKFLOW`/etc. Adding a
  flow means adding a value to `Mode` and a matching `flowRegistry` entry — the registry's
  `Record<Mode, ...>` typing turns a missed entry into a compile error instead of a silent runtime
  no-op.
- **`agent/hook-preflight.ts`'s dry-run check (`sh -n -c`) never executes hook commands, only
  parses them.** This must never be changed to an actual execution, or it would reintroduce
  exactly the risk it's meant to catch — running an untrusted/broken command for real before the
  agent's session has even started.
- **Commits in this repo follow [Conventional Commits](https://www.conventionalcommits.org/)**
  (`feat:`/`fix:`/`chore:`/`refactor:`/`docs:`/`test:`, with an optional scope). This mirrors what
  `agent/commit-metadata.ts` already enforces for commits the *agent* makes on target repos — keep
  the same convention for commits made in this repo's own history.

## Docs & language

The design source of truth is the Notion workspace "Szumrak — Autonomiczny Agent dla Repozytoriów"
(pages are in Polish; page 17 is the rollout plan). **Repo code and docs are English**; keep new
code English. When repo behaviour diverges from Notion, the repo is authoritative — update the
relevant Notion page's "Aktualny stan" callout rather than letting them drift.
