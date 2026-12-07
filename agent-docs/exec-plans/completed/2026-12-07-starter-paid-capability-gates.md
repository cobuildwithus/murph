# Gate phone calls, physical notes, and music generation to paid funding; add computer-use anti-spam guidance

Status: completed
Created: 2026-12-07
Updated: 2026-12-07

## Goal

Close free-Starter external-provider abuse vectors by extending the canonical paid-funding gate (already enforced for hosted image generation) to outbound phone calls (Retell), physical notes (Lob), and music generation (ElevenLabs), while keeping computer-use entitlement open and adding concise anti-spam/abuse guidance to `computer-use/SKILL.md`.

## Success criteria

- `readHostedPaidCapabilityAccess` (shared in `apps/web/src/lib/hosted-onboarding/image-generation-access.ts`, preserving `readHostedImageGenerationAccess`) is the single Web paid-funding owner for images, phone calls, physical notes, and music.
- Personal Starter (`direct_starter`) and unpaid group containers (`thread_container` without paid/Family owner, active sponsorship, or remaining fulfilled credit purchase) fail closed before creating rows or hitting external providers on:
  - `POST /api/internal/phone-calls` (`HOSTED_PHONE_CALL_SUBSCRIPTION_REQUIRED`, HTTP 403)
  - `POST /api/internal/physical-notes` — including the complimentary first note (`HOSTED_PHYSICAL_NOTE_SUBSCRIPTION_REQUIRED`, HTTP 403)
  - ElevenLabs `music` egress in `apps/cloudflare/src/runner-egress-intercept.ts` (`MURPH_MUSIC_SUBSCRIPTION_REQUIRED`, HTTP 403), while preserving `recapMediaScoped` pair-recap music and ordinary ElevenLabs TTS voice memos.
- Paid personal plans, Family-sponsored plans, lapsed previously-paid personal accounts spending remaining fulfilled paid usage-credit purchases, paid/sponsored/credit-funded groups (including game rooms resolving paid funding on their allowance beneficiary), and existing replays/recoveries preserve full behavior. Active paid accounts retain their complimentary first physical note even when remaining monthly usage reaches zero.
- `packages/operator-config`, `packages/assistant-engine`, and `apps/cloudflare` map the new subscription-required errors cleanly to truthful member-facing subscription guidance (directing personal Starter accounts to `https://www.withmurph.ai/settings#subscription` and unpaid groups to paid group funding, never retrying or claiming delivery), including Linq typed `generation_failed` results and Telegram deferred song delivery (single- and multi-bubble).
- `packages/assistant-engine/skills/computer-use/SKILL.md` discourages spam/abuse/impersonation/bulk-messaging/fake-engagement and third-party media-download redistribution within instruction budgets, without restricting legitimate computer-use entitlement.
- Owner docs (`agent-docs/product-specs/starter-usage.md`, `agent-docs/product-specs/physical-notes.md`) match the updated contract.
- Focused unit/route/worker/engine tests, typechecks, doc guards, and a focused real-Codex live assistant journey pass.

## Scope

- In scope:
  - `apps/web/src/lib/hosted-onboarding/image-generation-access.ts`
  - `apps/web/src/lib/phone-calls/service.ts`
  - `apps/web/src/lib/physical-notes/service.ts`
  - `apps/cloudflare/src/runner-egress-intercept.ts`
  - `apps/cloudflare/src/runtime-platform/physical-notes-port.ts`
  - `packages/operator-config/src/elevenlabs-runtime.ts`
  - `packages/assistant-engine/src/assistant-codex/dynamic-tools.ts`
  - `packages/assistant-engine/src/assistant-codex/generate-voice-memo-tool.ts`
  - `packages/assistant-engine/src/assistant/channels/descriptors.ts`
  - `packages/assistant-engine/skills/computer-use/SKILL.md`
  - Focused tests across `apps/web`, `apps/cloudflare`, `packages/operator-config`, `packages/assistant-engine`
  - Owner docs (`agent-docs/product-specs/starter-usage.md`, `agent-docs/product-specs/physical-notes.md`)
- Out of scope:
  - Gating `computer-use` behind a paid subscription (explicitly excluded by user).
  - Gating ElevenLabs TTS voice memos.
  - Database schema migrations or wire-schema breaking changes.

## Constraints

- Technical constraints:
  - Zero deploy-skew breakage across Web/Worker/Runner:
    - Music generation calls the already-deployed `HOSTED_RUNNER_WEB_CONTROL_ROUTES.imageGenerationAccess` endpoint so Worker deploys safely against both old and new Web.
    - Physical notes throws HTTP 403 (`HOSTED_PHYSICAL_NOTE_SUBSCRIPTION_REQUIRED`) without adding a new response-schema enum value; older Runners map 403 to `permission_denied`, newer Runners surface the exact subscription message.
    - Phone calls throws HTTP 403 (`HOSTED_PHONE_CALL_SUBSCRIPTION_REQUIRED`); older Runners handle 403 cleanly without placing a call, newer Runners surface the exact subscription message.
  - Keep `computer-use/SKILL.md` well under its `instruction-budgets.json` cap (18,650 chars).
  - Keep database transactions short with zero external I/O inside transactions.
- Product/process constraints:
  - Replaying an already-created phone call or physical note must remain idempotent and never blocked by later plan changes.
  - Game recap music (`recapMediaScoped`) remains exempt from paid-media gating.
  - Apply Product UX journeys and `$verify-murph-assistant` live journey for user-visible behavior changes.

## Risks and mitigations

1. Risk: Older physical-notes tests or Postgres concurrency tests seed `billingStatus: "active"` without paid `HostedMemberBillingRef` or mock `readHostedAiUsageGate` without `allowanceSource`.
   Mitigation: Inspect every phone-call and physical-note test fixture, update paid fixtures to carry explicit paid `allowanceSource` / `HostedMemberBillingRef`, and add explicit Starter and unpaid-group denial tests.
2. Risk: Telegram defers `elevenlabs_music` generation until delivery (`descriptors.ts`), where a generic catch previously fell back to Murph's optimistic text without attaching a song.
   Mitigation: Catch `ELEVENLABS_MUSIC_SUBSCRIPTION_REQUIRED` explicitly in `deliverTelegramVoiceMemo` and send the truthful subscription guidance instead of Murph's optimistic song text.
3. Risk: Existing Cloudflare `runner-egress-intercept` tests for `elevenlabs_music` do not stub the Web control-plane access check.
   Mitigation: Inspect all `elevenlabs_music` Worker tests and stub the access check cleanly, plus add explicit Starter denial, paid allow, Web-unavailable 503, TTS-unaffected, and `recapMediaScoped`-exempt tests.

## Tasks

1. Generalize paid-funding helper in `apps/web/src/lib/hosted-onboarding/image-generation-access.ts` (`readHostedPaidCapabilityAccess`, transaction-safe) while preserving `readHostedImageGenerationAccess`.
2. Enforce `readHostedPaidCapabilityAccess` in `apps/web/src/lib/phone-calls/service.ts` and `apps/web/src/lib/physical-notes/service.ts`, and wire `HOSTED_PHONE_CALL_SUBSCRIPTION_REQUIRED` / `HOSTED_PHYSICAL_NOTE_SUBSCRIPTION_REQUIRED` through `physical-notes-port.ts` and `dynamic-tools.ts`.
3. Enforce paid-media access for non-recap `elevenlabs_music` in `apps/cloudflare/src/runner-egress-intercept.ts`, map `MURPH_MUSIC_SUBSCRIPTION_REQUIRED` in `packages/operator-config/src/elevenlabs-runtime.ts`, and surface it cleanly in `generate-voice-memo-tool.ts` and Telegram `descriptors.ts`.
4. Add concise anti-spam/abuse and non-deliverable third-party download guidance to `packages/assistant-engine/skills/computer-use/SKILL.md`.
5. Update owner docs (`starter-usage.md`, `physical-notes.md`) and add/update focused tests across all touched packages.
6. Run focused unit/route/worker/engine tests, typecheck/lint/doc checks, and a focused real-Codex live assistant journey (`$verify-murph-assistant`).
7. Self-review diff, run `pnpm complexity:diff`, archive plan via `scripts/finish-task`, and report verification results.

## Decisions

- Reuse `HOSTED_RUNNER_WEB_CONTROL_ROUTES.imageGenerationAccess` for ElevenLabs music gating so Worker and Web have zero deploy-skew dependency.
- Use HTTP 403 structured error codes (`HOSTED_PHONE_CALL_SUBSCRIPTION_REQUIRED`, `HOSTED_PHYSICAL_NOTE_SUBSCRIPTION_REQUIRED`) instead of changing `hostedPhysicalNoteSendResponseSchema`, preserving backward compatibility with deployed Runners.

## Verification

- Commands run after final edits:
  - `pnpm --dir apps/web exec vitest run --no-coverage test/hosted-image-generation-access.test.ts test/hosted-image-generation-access-route.test.ts test/phone-calls-reservation-usage.test.ts test/physical-notes-service.test.ts test/physical-notes-replay.test.ts test/phone-calls-service.test.ts test/hosted-execution-usage-allowance.test.ts` (374/374 passed)
  - `pnpm --dir packages/operator-config exec vitest run --no-coverage test/elevenlabs-runtime.test.ts` (38/38 passed)
  - `pnpm --dir packages/assistant-engine exec vitest run --no-coverage test/assistant-phone-calls.test.ts test/assistant-physical-notes.test.ts test/assistant-codex-generate-voice-memo-tool.test.ts test/channel-helpers.test.ts test/assistant-codex-computer-tools.test.ts test/instruction-budgets.test.ts test/assistant-service-runtime.test.ts` (293/293 passed)
  - `pnpm exec vitest run --config apps/cloudflare/vitest.config.ts --no-coverage apps/cloudflare/test/runtime-platform-physical-notes-port.test.ts apps/cloudflare/test/runner-egress-intercept.test.ts` (256/256 passed)
  - `pnpm --dir apps/cloudflare test:workers` (11 files, 25/25 passed)
  - `pnpm typecheck`, `pnpm --dir apps/web lint` (0 errors), `pnpm docs:hygiene`, `pnpm docs:gardening`, `pnpm complexity:diff` (all passed)
  - Local 3-subagent deep review completed (explicit user opt-out from final ReviewGPT after all 4 managed ReviewGPT browser lanes were blocked); all accepted findings remediated and verified before merge.
  - `pnpm test:assistant:live -- --test "explains Starter phone-call subscription requirement cleanly without retrying"` and `"declines spam browser automation without opening the hosted browser"`: **Hold** (blocked before provider action across all local subscription Codex homes: `unauthorized` / `usageLimitExceeded` / `unrecognized`; needs an authenticated/in-quota Codex home or `--auth provider`).
  - Opt-in PostgreSQL concurrency suites (`apps/web/test/phone-calls-game-allowance-postgres.test.ts`, `apps/web/test/physical-notes-postgres-concurrency.test.ts`): verified in required CI PostgreSQL shards.
Completed: 2026-12-07
