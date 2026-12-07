# Cut hosted group-chat AI usage and fix foreground attribution

Status: completed
Created: 2026-12-06
Updated: 2026-12-06

## Goal

Cut hosted group-chat AI spend per reply without patching Codex CLI and while keeping `gpt-6.2-sol` as the group default model, and fix foreground usage attribution/validation defects uncovered during the audit.

## Success criteria

- Foreground `turn_profile_json` records per-request `cacheWrite` / `cacheWrite12h` (plus optional `model`/`serviceTier`), foreground extraction recognizes `contextCompaction` / `collabAgentToolCall` and captures deduplicated per-response completions without dropping pre-output compaction usage, contradictory cache buckets (`cached + write > input`) are rejected consistently, and operator-funded malformed image records do not debit member allowance.
- Hosted group conversation replies use default 30m prompt-cache retention (`promptCacheRetention: null`) instead of opting every group turn into 12h (`$5/M`) cache writes; private direct replies keep 12h retention.
- Unchanged `groupRoomModel` pages and already-sent `read_game` rule blocks are suppressed on proven resumed group threads (re-injected on cold start, edit, clear/inactive, or post-compaction), and both `group_room_model` and `game_lore` support digest-checked incremental `patch`/`append` writes to avoid full-document output-token rewrites.
- Held-draft group reconsideration (`providerRequestOrdinal = 1`) on the same resumed thread sends only newly arrived delta text/media and does not duplicate Request 0's prompt, inbound photos, or unchanged room-model prompt.
- Eager group tool surface is trimmed (splitting eager `murph.group_read_shared` from deferred `murph.group_data` mutations, deferring `update_game`, `stop_phone_call`, and `leave_group`) and batched trusted image completions (`trustedCompletions.length > 1`) no longer toggle `assistantStyleSettingsAuthorized` to rotate threads twice.
- Warm-process thread vitals (`warmThreadTokenUsage`) are preserved per session thread so isolated/ephemeral turns and flex scheduled runs (now isolated to one-shot processes) do not clobber or kill group idle-compaction eligibility.
- Group chat inbound photos are budgeted and physically downscaled in `tempRoot` via `sharp` (never modifying canonical vault files: max 6 inline images per group turn with explicit omission note, `detail: 'high'` instead of `'original'`, 1024px max edge single photo / 768px max edge multi-photo gallery, JPEG q82), group `read_shared` result cap is tightened from ~1.05 MiB to 324 KiB, group thread containers set `hostedAssistantSubagentModelOverridesAllowed = false` so spawned subagents inherit `gpt-6.2-sol` + `low` effort, and `finish_without_reply` safely interrupts the live group turn when no other tool/steer is in flight to eliminate the redundant closing LLM round-trip (pure TypeScript, no Codex CLI patch).
- Focused vitest suites, typechecks, `pnpm complexity:diff`, `pnpm verify:workspace-boundaries`, and `pnpm docs:hygiene` pass.

## Scope

- In scope: `packages/hosted-execution`, `packages/operator-config`, `packages/assistant-engine`, `packages/assistant-runtime`, `apps/web/src/lib/hosted-execution`, `apps/web/src/lib/hosted-onboarding`, `apps/web/src/lib/hosted-workspace`, and focused tests/instruction budgets.
- Out of scope: Codex CLI binary patches (`patches/codex-*.patch`, `Dockerfile.cloudflare-hosted-runner*`), switching default group model away from `gpt-6.2-sol` (e.g. `gpt-6.1-terra`), lowering `HOSTED_CODEX_AUTO_COMPACT_TOKEN_LIMIT` before measuring post-fix growth, production DB queries/secrets, pushing/PR creation unless requested.

## Constraints

- Technical constraints: No Codex CLI patches. Keep `gpt-6.2-sol` as group default. Preserve backward compatibility for persisted `CodexResumeState`, `turn_profile_json`, and `hosted_ai_usage` readers/writers. Keep transactions short and all usage telemetry strictly content-free.
- Product/process constraints: Keep group draft/reconsideration correctness guarantees (never lose unanswered asks or duplicate side effects). Preserve `show` body-omission and post-compaction invalidation invariants for `group_room_model`. Downscale/budget group photos without breaking direct-chat fine-detail photo analysis.

## Risks and mitigations

1. Risk: Suppressing `groupRoomModel` or `read_game` rules on a resumed thread after silent/in-turn compaction could leave the model missing room context.
   Mitigation: Clear persisted thread-context digests/rule-keys whenever compaction completes (in-turn or idle) and on any thread rotation, cold start, or digest change.
2. Risk: Tightening `cachedInput + cacheWrite <= input` or per-response attribution could reject synthetic legacy test fixtures or mismatch `thread/tokenUsage/updated` streams without `rawResponse/completed`.
   Mitigation: Prefer deduplicated per-response completions when present and valid, retain the repaired `thread/tokenUsage/updated` fallback for streams without raw completions, and verify all existing engine + web usage tests.
3. Risk: Reconsideration delta deduplication could drop context if Request 1 falls back to a fresh thread.
   Mitigation: Keep full accumulated prompt/media for transcript persistence and cold-thread fallback; apply delta-only prompt/media strictly when resuming the exact Request 0 Codex thread.
4. Risk: Interrupting `finish_without_reply` could race with reactions, steers, or rollout persistence.
   Mitigation: Only short-circuit `finish_without_reply` when the turn has no pending other tool calls/steers and after recording the terminal no-reply patch and any reaction patch, verified against scripted runtime, cold-resume, and held-draft tests (or keep safe fallback if any invariant conflicts).

## Tasks

1. Fix foreground per-response attribution, `turn_profile_json` write buckets, token-bucket validation (`cached + write <= input`), and malformed-image operator-funding precedence.
2. Switch foreground group conversation replies from 12h to 30m cache retention and protect warm thread vitals across isolated/flex work.
3. Add resumed-thread suppression for unchanged `groupRoomModel` & `read_game` rules (cleared on compaction) plus digest-checked incremental `patch`/`append` writes for `group_room_model` and `game_lore`.
4. Deduplicate held-draft group reconsideration payloads (text, inbound photos, room model) on same-thread Request 1.
5. Trim eager group tool schemas (split eager `read_shared` / defer `group_data` mutations, defer `update_game` & `stop_phone_call`) and fix `causalSeq == null` double thread rotation.
6. Downscale/budget group photos, tighten group `read_shared` projection & subagent overrides where safe, and wire safe terminal silence for `finish_without_reply`.
7. Run focused verification, typechecks, complexity/boundary/doc checks, review full diff, and commit with `scripts/finish-task`.

## Decisions

- Keep `gpt-6.2-sol` as default group model per explicit user direction.
- Keep `HOSTED_CODEX_AUTO_COMPACT_TOKEN_LIMIT = 132_000` unchanged until post-fix context growth is measured.
- Use resumed-thread digest suppression for `groupRoomModel` instead of `turn/start.additionalContext` to avoid chunk-envelope churn and double post-compaction retention.

- Use `sharp` physical downscaling (`1024px` single / `768px` gallery, EXIF `.rotate()`, JPEG q82) in ephemeral `tempRoot` copies with `detail: 'high'` rather than relying on undocumented Codex App Server `'low'` detail hints, keeping canonical vault files untouched and adding zero new dependencies (`sharp` is already a direct dependency of `@murphai/assistant-engine`).
- Gate group subagent model/effort overrides through Web's canonical `hostedAssistantSubagentModelOverridesAllowed` (`isThreadContainer !== true`) rather than passing thread-level `features.multi_agent_v2` overrides.

## Verification

- Builds & typechecks: `packages/hosted-execution`, `packages/operator-config`, `packages/assistant-engine`, `packages/assistant-runtime`, and `apps/web` all built and typechecked cleanly.
- Focused Vitest suites:
  - `packages/hosted-execution`: `hosted-runtime-control.test.ts` (45/45 passed).
  - `packages/assistant-engine`: `app-server-protocol`, `codex-runtime-helpers`, `assistant-codex-final-coverage` (67/67), `assistant-codex-runtime-config`, `assistant-codex-turn-planning`, `assistant-codex-runtime-turns`, `assistant-codex-group-tool` (118/118), `assistant-group-room-model`, `assistant-group-room-model-tool`, `assistant-game-tools`, `assistant-codex-images`, `assistant-attachment-evidence-model`, `assistant-local-service-live-input` (35/35), `assistant-automation-reply-event-path`, `instruction-budgets` (12/12), `instruction-reference-integrity`, and real-Codex `assistant-usage-input-measurement` (5/5: `group` -8.65% / -13,458 B, `groupAvailable` -12.75% / -20,892 B, `gameGroup` -9.03% / -13,254 B, `direct` 0.00%, `mealCloseout` 0.00%).
  - `packages/assistant-runtime`: `hosted-runtime-idle-maintenance.test.ts` passed.
  - `apps/web`: `hosted-execution-usage-allowance.test.ts` & `hosted-runtime-internal-routes.test.ts` (313/313 passed).
- Repo guards: `pnpm complexity:diff`, `pnpm verify:workspace-boundaries`, `pnpm deps:guard`, and `pnpm docs:hygiene` all passed cleanly.
Completed: 2026-12-06
