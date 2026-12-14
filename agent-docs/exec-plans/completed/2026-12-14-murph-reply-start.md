# Shorten iMessage reply startup

Status: completed
Created: 2026-12-14
Updated: 2026-12-14

## Goal and product UX

- Outcome. Reduce the wait for Murph to start acting on an accepted message while preserving the actual reply, its audience and delivery guarantees.
- Reaches. Exercise ordinary direct messages on a running assistant and a fresh invocation, including the first message after idle. Check concurrent input, duplicates, group routing and failure recovery where the changed path is shared.
- Proof. Compare bounded synthetic request counts and ordering before and after, including deferred dependencies. Check the composed path through a stub provider where available. Distinguish local turn start, typing, provider acceptance and device delivery.

## Scope and constraints

Trace ingress, wake, workspace restoration, mailbox staging, assistant setup and reply handoff. Remove demonstrated redundant waits. Retain consent, identity, lease, routing, durable acceptance and delivery checks. Keep prompts, provider configuration, retry policy, production resources and real messages outside the change.

## Tasks

1. Establish timing boundaries, baseline behavior and existing recovery contracts.
2. Prove the identified waits with focused tests, then shorten the path at its existing owners.
3. Replay the affected journeys, run typechecks and tests, review the diff and record limitations.

## Changes and repeatable evidence

- For a prepared message on an established direct route, the PostgreSQL fixture records six preliminary queries and 18 statements from the first participant lock to commit, down from seven and 21 respectively. Counts exclude transaction control and post-response tasks. The access query includes the exact receipt ID, lane and sequence. A duplicate reuses those coordinates while the signal owner still checks active membership and repairs a missing workspace. The append reuses only a same-transaction, same-chat lock and still checks the current route together with workspace existence. Eligible members load routing in the access query, including a missing route. A miss on the eligibility predicate retains the exact game check and the routing lookup for inactive members. The ordinary preflight uses one connection for both reads.
- The Linq webhook loads OpenAI only for eligible classifier or opening-generation requests. The Telegram recovery branch loads its phone workflow only when a member needs it. The route import test caught both SDKs on the old path. A local esbuild comparison of the initial JavaScript reported 850 contributing modules and 4,962,991 bytes before deferral, 570 modules and 3,782,989 bytes after. It used Node ESM splitting with the same SDKs bundled and framework dependencies external in both runs. This measures the local import graph. Next's production output and network transfer size can differ. Importing the two SDKs alone in 12 fresh Node processes took 137 ms at the median after one excluded warmup. This measures only those imports.
- The opening path combines replay and bounded account-lifetime history, reads tone with access, and fetches just the latest other live conversation after consent. A replay keeps precedence. Another chat or an unconfirmed predecessor prevents a continuation.
- An exact runtime callback locks the member and then the retained owner in one statement. Target selection and launch preparation each use two statements instead of three. New claims, workspace publication and external-effect checks retain their own authority boundaries.
- Slot selection observes the actual snapshot and configuration reads. A ready standby can wait 25 ms for inputs. A fresh cold slot checks immediately. Ready inputs and an exact target match permit the existing combined RPC to bind, check readiness and start a conversation in one call, down from two for a cold allocation. The slot honors the caller's readiness deadline before launch, and launch retains the remaining command budget. Pending inputs and changed targets keep the split path. Older runners can ignore the optional deadline and still receive the relative timeout. A missing method permits fallback. A timeout leaves the owner in place for reconciliation without another launch.
- Four readers share pending outbox work. With one of nine reads blocked, the other eight can complete, up from three. The final sort stays chronological and a fatal read stops new work.

## Local replay

Use a synthetic workspace, the stub profile and an isolated database. Run `pnpm hosted-local e2e hot-admission-latency --profile e2e:stub` with `MURPH_E2E_HOT_ADMISSION_SAMPLES=10`. Run `pnpm hosted-local e2e cold-start-benchmark --profile e2e:stub` with `MURPH_E2E_COLD_START_TARGET=established-v2-r2`, `MURPH_E2E_COLD_START_WARMUP_COUNT=1` and `MURPH_E2E_COLD_START_SAMPLE_COUNT=3`. Measure from just before the webhook request to acceptance, the first authenticated read and typing requests for the chat, native turn start and the messaging stub's receipt. Missing signals stay absent. Exclude fixture setup, log flushing and teardown. Neither timing measures arrival on a phone.

The warm test verifies a single invocation, active wake acceptance, one send per turn, and no interventions after the fixture upload. The established cold test stops the setup runtime, checks the encrypted object, discards its local slot, and requires the next generation and exactly one successful restore. For a fresh workspace, set `MURPH_E2E_COLD_START_TARGET=first-contact`. This fixture exercises an activation and a message in the same first pass. Both fixtures use the supported one-second idle lifetime and match the native turn, App Server initialization and mailbox import to a single attempt. A smoke failure during startup supplies no latency sample.

## Review

The shared execution paths keep the same verified chat and member binding, consent and access checks, lock ordering, durable receipt, runtime generation and provider send rules. A stale or missing member, changed route, suspended replay or intervening chat cannot use the shortcut to claim another conversation. Production prompts, delivery text, timeouts and retry budgets stay unchanged.

Product UX review is Ready for the measured startup changes. Faster live service remains unverified.

## Verification and limits

- Compared the signed direct webhook on loopback PostgreSQL with the Temporal dispatch mocked. Each round ran the updated, original, original and updated implementations, in that order. Two rounds with 22 fresh fixtures per block and two warmups per block yielded 80 fresh events and 80 replays per version. Statement counts stop at commit and exclude transaction control. No provider request was made in that fixture.
- The established route handling a new event used 28 statements before and 24 after. Replays used 15 before and 13 after. The median handler time in milliseconds went from 92.9 to 83.1 for fresh events and from 30.7 to 26.6 for replays. Individual timing blocks disagreed and the slowest decile worsened. The statement reduction was consistent throughout.
- The full-stack comparison used the same signed synthetic webhook, local stub providers, two warmup replies before the warm samples and one excluded warmup per cold batch. The final encrypted trials ran in three independent batches of one with loopback-only storage after the default emulator restarted during health checks. The table shows p50 milliseconds from immediately before posting the webhook. The warm benchmark uses nearest rank. The established cold benchmark uses the middle of three fresh starts, each restoring an encrypted snapshot of at least 14 MB. The warm and cold rows below use different fixtures.

| Path | Samples | Acceptance | Read request | Typing request | Model turn | Reply at stub |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Warm, original | 10 | 47 | 136 | 823 | 794 | 1419 |
| Warm, before SDK deferral | 10 | 58 | 148 | 690 | 642 | 1320 |
| Warm, after SDK deferral | 10 | 41 | 85 | 558 | 543 | 1226 |
| Warm, final | 10 | 46 | 101 | 560 | 523 | 1106 |
| Cold, original | 3 | 4146 | 4345 | 12402 | 12265 | 16316 |
| Cold, before SDK deferral | 3 | 4177 | 4359 | 12618 | 12425 | 18230 |
| Cold, after SDK deferral | 3 | 4169 | 4338 | 16887 | 16765 | 19595 |
| Cold, final | 3 | 2916 | 3038 | 15454 | 15329 | 17643 |

The warm model-start p90 was 3523 ms originally and 2422 ms on the final run. The warm reply p90 went from 7210 to 3257 ms. The slowest final warm reply took 10498 ms. The p50 from import to decoding went from 174 to 44 ms. These small, unpaired runs do not establish which change accounts for the difference.

Each established cold start restarts the full local stack. All three final samples used the combined launch, restored a prepared snapshot and imported the event once. Webhook acceptance was faster at p50 while the p50 from acceptance to runner acceptance grew from 4948 to 7077 ms. The p50 from runner acceptance to restore completion went from 911 to 798 ms. Final model starts ranged from 8419 to 25489 ms. The slowest sample took 12913 ms from staging to the native turn alone. These results do not demonstrate faster end-to-end encrypted cold starts.

For the separate fresh-workspace check, the final three trials used one combined call each. The p50 was 22 ms to acceptance, 60 to read, 6054 to typing, 5942 to native turn, 6597 to the model stub and 6918 to the reply stub. Separate earlier three-trial runs before and after enabling the combined call had reply p50s of 5482 and 12275 ms. That variation prompted the alternating comparison below.

### Isolating the slot call

Two fresh-workspace runs each had one excluded warmup and eight measured messages. Temporary instrumentation alternated the combined and split paths in groups of four, first combined, split, split, combined and then the reverse in the second run. The Worker reported the expected path for all 16 starts. All calls used the same rebuilt runner and the same final Web code. The source and diff matched their starting hashes after each run.

| Metric in ms, median of eight per path | Two slot calls | One slot call |
| --- | ---: | ---: |
| Worker time in slot calls | 5252 | 5087.5 |
| Acceptance to runner acceptance | 5690.5 | 5527 |
| Webhook to native turn | 10331 | 9137 |
| Webhook to reply stub | 12198 | 10723.5 |

The split path sums binding and readiness with supervised start. The combined path reports both under start. The two runs favored different paths. The removed round trip is repeatable, while these local timings do not isolate a stable amount saved.

For encrypted restores, two complete batches of four ran in opposite orders. Across those complete results (4 per path), median slot time was 4074 ms with split calls and 3903 ms with the combined call. Median model starts were 12107.5 and 10148.5 ms, respectively. Including the three individually verified trials from the interrupted comparison gives six split and five combined observations with median model starts of 10988.5 and 12380 ms, respectively. One combined start took 57089 ms, including 42233 ms after staging. A later sample hit the existing container readiness deadline while waiting for native startup and ports. Its replacement imported the message once and sent one reply. That recovered trial failed the single-attempt assertion and is excluded from both summaries.

In the eight trials with additional stage timings, the App Server accounted for 871 to 9358 ms before the native turn. Resuming the thread took 482 to 7699 ms within that time. The 42-second delay did not recur with this instrumentation, so its precise cause remains unknown.

The shared host was heavily loaded. Warm model-start times ranged from 278 to 8045 ms on the original run, 265 to 11782 ms before deferring SDKs, 297 to 10787 ms after deferral and 294 to 2426 ms on the final run. Earlier runs varied in both directions. Excluded incomplete runs included startup errors, missing telemetry and extra runtime attempts. This exercise verifies the local paths and the work eliminated. A production latency claim needs a rollout and observations under similar traffic. These local tests did not contact members or deploy production.

The first PR run found a message-edit test double that expected separate route and workspace reads. It now verifies both lookup arguments and returns a missing workspace, preserving the check that the transaction repairs it before appending. The expanded Web suite passed 1,310 tests in 42 files.

All 3,250 focused Web, PostgreSQL, Cloudflare and assistant tests passed, as did the three application and package typechecks, Web lint, complexity, workspace boundaries, provider request checks, dependency checks, documentation gardening and the whitespace check. Documentation hygiene still flags three pre-existing active plans over the age limit. No provider input or stored format changed.
Completed: 2026-12-14
