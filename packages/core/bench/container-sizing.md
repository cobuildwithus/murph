# Container sizing investigation

## November 30, 2026 runner downgrade benchmark and canary specification

**Test two vCPUs and 4.5 GiB on Cloudflare.** Keep one standby and the 6 GB disk. Test a production downgrade only after the canary measures reply latency, memory pressure and actual cost on Cloudflare.

### Local measurements

Each observation used a fresh, network-isolated Linux AMD64 container running on an Apple M4 Max under Docker Desktop. All shapes used the same cached Murph runner image (`1648e98b538c`, bundle revision `eda3403dd773`), Node 24.22.1 and Codex 0.172.0. Docker enforced each CPU quota and RAM cap with swap disabled. The host had other workloads. Rotating order within blocks reduces host drift. Image pages and disk caches could remain warm across container launches.

Hydration measures process start to the runner's ready watermark. The first turn starts a real Codex App Server process through Murph's packaged adapter. A deterministic loopback provider supplies a short response. The second turn resumes the same thread. The fixture initializes the model catalog before timing the first turn. The clock ends at the adapter's verified final text. Cloudflare allocation, remote image loading, R2 transfer, model inference, mailbox routing and final message delivery are outside this clock.

The restore harness from revision `2abb58165e` uses the production workspace snapshot port with synthetic encrypted data. It fetches from loopback, authenticates, decompresses, extracts and replaces the workspace. The harness verifies the SHA-256 digest of each restored file after timing. The runner and native Codex process stay resident throughout. Memory peaks include fixture generation, the loopback server and filesystem cache.

The main comparison used eight fresh containers per shape. Each restored a roughly 50 MiB encrypted / 125 MiB unpacked, 1,000-file workspace twice after one excluded warmup. Values below are medians across containers in milliseconds. For restore, each container contributes its median measured time.

| vCPU / GiB | First healthy response | Hydrated | First turn | Warm follow-up | Restore |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2 / 6 | 844 | 1,297 | 1,591 | 122 | 690 |
| 2 / 4.5 | 828 | 1,280 | 1,584 | 118 | 696 |
| 2 / 4 | 825 | 1,314 | 1,586 | 121 | 677 |
| 1 / 3 | 1,105 | 1,548 | 2,511 | 135 | 1,106 |

Eight paired first-turn comparisons at 4.5 GiB ranged from -4.7% to +18.4%. The small sample supports screening candidates. A production p95 needs a larger native sample.

The large fixture used roughly 256 MiB encrypted / 640 MiB unpacked, 1,000 files and two fresh containers per shape, each with one measured restore after warmup. Peaks are maximum cgroup readings across the two containers.

| vCPU / GiB | Large restore (ms) | Peak (GiB) |
| --- | ---: | ---: |
| 2 / 6 | 3,085 | 3.17 |
| 2 / 4.5 | 3,174 | 3.17 |
| 2 / 4 | 3,062 | 3.17 |
| 1 / 3 | 3,952 | 3.00 |

The contention case used 2,500 files, roughly 16 MiB encrypted and 125 MiB unpacked. Each of six balanced blocks tested all three shapes. As the restore process announced fixture readiness and entered its initial restore, the parent issued an additional turn on the resident thread. Below, the ordinary warm turn provides a within-container comparison. The restore column measures the subsequent restore, after the overlapping turn.

| vCPU / GiB | First turn (ms) | Ordinary warm turn (ms) | Warm turn at restore start (ms) | Restore (ms) |
| --- | ---: | ---: | ---: | ---: |
| 2 / 6 | 1,560 | 116 | 111 | 403 |
| 2 / 4.5 | 1,572 | 116 | 101 | 399 |
| 1.5 / 4.5 | 1,752 | 117 | 130 | 424 |

All 58 measured containers completed and verified their results. Kernel memory events under the three-GiB cap recorded reclaim at the limit during the large fixture. All two-vCPU profiles finished that fixture without hitting their caps. All measured shapes recorded zero OOM kills.

The fractional-CPU candidate had a 12% longer median first turn than the two-vCPU control in the contention suite. At two vCPUs, the 4.5-GiB candidate left about 1.33 GiB above the largest observed stress-test peak. The 4-GiB candidate left about 0.83 GiB. Start with the larger margin and retain both vCPUs.

### Cloudflare canary specification

The first candidate reserves 4,608 MiB with two vCPUs and a 6,000 MB disk. A 4,096 MiB candidate would save a further 8.3% of the baseline memory charge. Keep the production standby target at one and match the image digest, model, CPU, warm lease and fixture across arms. Compare runs within the same observed region. At equal running time, these candidates reduce allocated GiB-seconds by 25% and 33.3%, respectively. Savings on the memory line also depend on included usage and which running instances take the new size. Compare CPU-seconds and allocated GiB-seconds per completed workload as well as duration. [Container pricing](https://developers.cloudflare.com/containers/platform/pricing/)

The release builder currently specifies the `default` scheduling policy. Cloudflare's documented legacy floor of 3 GiB per vCPU excludes both two-vCPU candidates on that path. First confirm whether Cloudflare can permit the requested size on the existing application. The documented route uses the public-beta `durable_object` policy, which accepts independently specified CPU and memory. It requires a new application, a new Durable Object class and namespace, and a direct Container API implementation of startup, readiness, request forwarding, timeouts and shutdown. The application must enforce its capacity limit. [Legacy size table](https://github.com/cloudflare/cloudflare-docs/blob/4a3816d25087/src/content/docs/containers/platform/limits.mdx#custom-instance-types) · [Cloudflare's clarification](https://github.com/cloudflare/cloudflare-docs/pull/35101) · [Current limits](https://developers.cloudflare.com/containers/platform/limits/) · [Migration guide](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-scheduling-policy/)

1. If a replacement is required, register the existing host-specific HTTP and HTTPS intercepts on every start. Verify provider authorization remains inside the Worker and direct R2 upload, standby claiming and write fencing still work. Match the release image and capacity controls. [Outbound interception](https://developers.cloudflare.com/containers/configuration/outbound-traffic/)
2. Route only synthetic allocations to the candidate during testing. Exercise startup, standby readiness and claim, idle retirement, recovery after a failed start, and restore/checkpoint integrity. Bind each logical allocation to one namespace for its lifetime. Let active leases finish in their original namespace. Restore fresh allocations from the canonical workspace checkpoint.
3. With a legacy sizing exception, compare the two sizes on that policy using synthetic allocations. For a migration, measure three arms on the same image. Use synthetic runs on the existing six-GiB policy as control, six GiB on the replacement as the migration control, and 4.5 GiB on the replacement as the sizing candidate. Cover a cold start, a standby claim, a warm follow-up, and foreground input arriving during a large restore or device import. Pair fixture, image and region and interleave the runs. Measure inbound acceptance to first visible reply and completed delivery, plus runtime-ready time, verified restore time, peak memory and billing per completed unit of work.
4. For promotion, collect at least 200 observations per arm and critical path, then continue if the p95 estimate is inconclusive. On both p50 and p95, require the one-sided 95% upper confidence bound on extra latency to fit within 5% of control, capped at 100 ms for cold paths and 10 ms for warm paths. Apply it to the sizing comparison and to the total change from the current fleet. The tolerances are a product decision. Exact equality cannot be inferred from finite samples.
5. Require successful verified restores and healthy delivery, zero OOM kills or unexpected restarts, and at least 20% headroom above the measured non-reclaimable working set in representative overlapping workloads. Recheck Cloudflare resource metrics and application failures over a full daily sync cycle. Project the whole bill at the same workload mix, including standby hours, and require at least 10% savings before rollout. Proceed with new allocations only once the latency, reliability and cost gates pass. Preserve original-namespace routing through retirement of old slots. Live provisioning, traffic changes and rollback are separate operator actions.

## September 2026 investigation

Synthetic evidence collected September 9, 2026. Baseline source: `58acfe349f`.
This record describes local measurements and their limits; it is not a production
sizing approval or a message-latency guarantee.

## Follow-up candidate for PR #3116

The follow-up starts from the initial candidate reconciled with main
`954546eb0e`. It retains the original allocation, archive-pipe, automation and
cancellation changes, and adds the measured changes below. Final source and
verification are reviewed with the PR. No container sizing change is included.

### Availability context

Keep every event revision spine, but do not retain or schema-parse payloads of
observations that cannot contribute to blood/body/pressure availability. History
records retain their existing validation. Corrections, actual deletion state,
equal revisions, malformed relevant records and newer irrelevant observations
must preserve the old reader's result and errors.

Two alternating 1-vCPU / 3-GiB pairs used the final source with only the previous
availability owner substituted for the baseline. The large shard contains 16,000
synthetic observations and large irrelevant payloads.

| Median | Previous availability reader | Candidate |
| --- | ---: | ---: |
| Full refresh CPU | 525 ms | 144 ms |
| Full refresh wall | 542 ms | 181 ms |
| Full refresh endpoint heap delta | 96.8 MB | 37.7 MB |
| Full refresh sampled maximum loop delay | 254 ms | 33 ms |
| Repeat refresh CPU | 646 ms | 331 ms |
| Repeat refresh wall | 683 ms | 337 ms |

Heap deltas use decimal MB and are phase endpoints, not peaks. Whole-container
peaks still include fixture preparation and do not show a comparable reduction.
Final timer probes stopped after 512 visits: timer dispatch lag 2.49–4.26 ms and
abort-to-return 1.23–1.71 ms, following about 29.5 ms of pre-timer source reading.
The native yield cadence remains 256 lines. These are local scan measurements,
not a hosted foreground deadline.

A focused real-Codex journey uses the production context refresh and system-prompt
builder after a weight observation is corrected to an unrelated metric. It
confirms blood-test presence without claiming an unlisted body measurement exists
or proving its absence. The `gpt-6.1-sol` local-subscription run passed with one
provider request, no tool/command actions, and no canonical writes. Three prior
subscription attempts failed before provider action; no auth material was copied.
Thirteen focused tests pass. Fourteen baseline/candidate differential cases,
including actual `lifecycle.state: "deleted"` records, match availability, errors,
context refresh results and complete assembled context-prompt hashes exactly.

### Interrupted restore

On failed download/decryption, clear only the archive collector's initialized
prefix. This erases every plaintext byte written by that collector without
dirtying uninitialized pages. Successful restore still authenticates the complete
archive before extraction and clears the complete populated buffer.

Three alternating fresh-container pairs at 1 vCPU / 3 GiB advertised a 480-MiB
compressed archive and failed transport after 64 KiB. Median rejection CPU fell
from 224 to 99 ms, wall time from 234 to 100 ms, and RSS increase from 484 to
4.34 MiB. Three new tests prove zero/partial-prefix wiping, untouched suffix,
original-error preservation, unchanged durable root and temporary cleanup.

A separate warmed 640-MiB plain restore repeated at 2,973.92 MiB cgroup peak,
98.08 MiB below the limit, without memory-limit or OOM events. The highest 50-ms
sample, within 7.4 MiB of that peak, contained approximately 773 MiB anonymous,
2,105 MiB file-cache and 86 MiB kernel memory. The synthetic fixture retains its
source, encrypted archive, old root and restored root. Neither this peak nor the
earlier 333-MiB margin is a production headroom estimate; resident Codex children
remain outside this proof.

### Rejected follow-up candidates

- Skipping duplicate import preparation: correction and disjoint-import runs
  improved, but replay medians varied substantially. Five alternating replay-only
  pairs against one immutable 50,000-event fixture still measured CPU 2.53 to
  2.94 seconds and wall 2.54 to 2.95 seconds. Most of that difference was in the
  unchanged identity-index path, before the proposed optimization executes.
  This does not establish a causal regression or a reliable overall win; defer
  the optimization. Only behavior-preserving cache-admission and shared-novelty
  simplifications remain, with no throughput claim.
- Query visitor conversion: inconsistent CPU/RAM results and changed precedence
  between a later malformed JSON row and an earlier schema error. Original reader
  retained.
- Two-limb FNV hash: exact IDs in all six 50,000-point comparisons, but median
  rebuild CPU increased 12.22 to 13.81 seconds and wall 12.41 to 14.07 seconds
  across three alternating pairs. Original BigInt implementation retained.
- Compression `-T1` and `--single-thread`: no CPU/wall improvement across paired
  1-vCPU and 2-vCPU creation/verified-restore runs. Existing `-T2` retained.
- Skipping per-row awaits or increasing the native yield interval did not
  establish a consistent benefit. Existing callback and cancellation semantics
  remain unchanged.

### Follow-up verification status

Focused proof covers the final core import/session/preemption paths
(194 tests), canonical availability (13 tests), archive restoration (37 tests), importer
forwarding/alias repair (45 tests), service yielding/retry (6 tests), and changelog
rendering (10 tests). Core and assistant-engine typechecks pass after integration;
Cloudflare typecheck passes for the snapshot change. The live context journey and
its deterministic production-derived fixture pass.

The complexity guard now passes: core mutation debt falls from 371 to 370 and its maximum
remains 135. Cache admission is decided once, with one full-index fallback, and
evidence novelty is derived once for its two consumers. All cancellation checks
are preserved. Required PR CI and final external review are separate gates;
the historical results below are not their substitutes.

Follow-up Docker ownership inventories record 15 context containers (14 successful
and one corrected harness discovery failure), 11 successful snapshot containers,
three successful query containers, and eight successful import/control containers.
None reported an OOM kill and none remain. Heavy Docker comparisons were serialized;
the shared host and emulation still introduce measurement variation.

### Native PR CI and external review

The native runner budget job passed three alternating samples per revision on
Linux x86_64 with 1 vCPU / 6 GiB, network disabled. It compared base
`6730a3d6776b5799bb741a3604d8bddc7b950957` with merge candidate
`358f215cb59cae1369295f102f98ad7ec3cc07e8`, whose proven second parent is PR head
`da1688134d7cb83bbb9a29db4b696197bb6f55ff`.

| Median | Base | Merge candidate |
| --- | ---: | ---: |
| Boot CPU | 989.505 ms | 981.039 ms |
| Boot wall | 898 ms | 931 ms |
| 8,000-event seed CPU | 1,011.543 ms | 972.060 ms |
| 8,000-event seed wall | 1,049.130 ms | 961.290 ms |
| New import CPU | 307.474 ms | 273.314 ms |
| New import wall | 322.940 ms | 293.498 ms |

All six runs passed canonical readback and identical semantic hashes for new,
disjoint, replay and correction scenarios. Boot wall increased 33 ms (3.7%) while
its CPU decreased slightly; a passing regression budget is not zero added latency.
Base boot wall samples were 852, 898 and 907 ms; corresponding candidate samples
were 931, 887 and 949 ms. The candidate ran second in the two slower pairs and
first in the faster pair. These overlapping ranges suggest an order effect but
do not establish its cause or clear the latency uncertainty.
Boot covers packaged hydration and `/health`. Every import sample used
`liveSignal: false`. This lane does not prove foreground service interruption,
context refresh, provider start/delivery, or 3-GiB memory headroom.

The full GPT-6 Pro PR review of that authored head returned PASS with no qualifying
findings. Exact-turn and response-model metadata matched the requested model;
the response file was captured about 645 seconds after waiting began, after the
waiter's ten-minute refresh. The reviewer inspected all
40 changed files, ran nine bounded archive probes and the four resource-probe
tests, and did not rerun the full workspace suites. Three additional GPT-6 Pro
audits covered foreground context, foreground-over-sync, and snapshot/query work.
All completed with matching model/turn/hash evidence and no qualifying introduced
defect. Each returned `LATENCY_REVIEW_OUTCOME: EVIDENCE_GAP`: the code review was
complete, but accepted-message-to-provider and durable-reply latency at the
smaller shape was not established. This is not a missing-snapshot review failure
or approval of downsizing.

The context audit confirmed that the 64-check foreground refresh cannot reach
the new yield before physical line 257; group turns skip this private refresh.
The changed owners add no database or provider operation. They do add synchronous
observation-relevance checks, an async text-reader wrapper, and scheduling points
in full/background scans and import preparation. Those points allow cancellation
to run while the canonical lock is still held; they do not release the lock.
Full-file read/decompression, normalization and entered canonical publication
remain latency boundaries. No speculative production fix was justified by these
reviews. A fixed-arrival native/hosted base/head comparison must cover actual
mailbox demand, service cancellation, lock release, provider request and durable
reply handoff before claiming unchanged foreground tail latency.

Initial CI found one independent failure: the logging guard could not recognize
an inline hash of the synthetic context prompt. Computing the digest before the
log call preserves emitted bytes and timing while making the metadata boundary
explicit. The corrected guard and assistant-engine typecheck pass. One additional
1-vCPU / 3-GiB small-context container completed all six phases with identical
context hashes, exited successfully without OOM and was removed. This proof-only
correction changes no production source; its final exact-head CI remains pending.

## Question and method

Compare the current custom 2-vCPU / 6-GiB runner with 1 vCPU / 3 GiB while
preserving a 6-GB disk allocation. Use the actual assembled production runner and
its pinned Node 24.14.1 / Codex 0.153.4 base. Workloads run sequentially in fresh
network-disabled Docker containers, with matching memory/swap limits (no swap),
a read-only benchmark mount, and synthetic vaults on the container writable layer.

The Docker VM has 16 CPUs and about 19.5 GiB RAM. The host is ARM and the
production image is AMD64, so these are emulated, same-host comparisons.
They do not reproduce Cloudflare CPU hardware, image demand loading, network,
provider inference, scheduling, or delivery. Task builds and tests are paused
during measured rounds. Existing unrelated containers are preserved.

Whole-container counters cover Node, child processes and file cache. Peak memory
includes synthetic setup and verification; it is not incremental runtime heap.
A 10-ms heartbeat is a responsiveness probe, not a member-message latency metric.
Short synchronous runs without a timer sample cannot claim zero event-loop delay.

## Initial paired matrix

Three alternating fresh-container rounds per configuration, using the same
unchanged image. Each restore container performs its own warmup and three
verified measured restores of an approximately 50-MiB encrypted / 125-MiB
unpacked fixture with 1,000 files.

| Median wall time | 2 vCPU / 6 GiB | 1 vCPU / 3 GiB | Difference |
| --- | ---: | ---: | ---: |
| Packaged healthy hydration | 2.762 s | 3.061 s | +0.299 s |
| Initial 8,000-event mixed-zone import | 1.780 s | 1.916 s | +0.136 s |
| Twelve-event update against history | 0.564 s | 0.793 s | +0.229 s |
| Disjoint session-cache import | 0.138 s | 0.290 s | +0.152 s |
| Authenticated encrypted restore | 1.136 s | 2.416 s | +1.280 s |

All 18 containers exited successfully, with no OOM events. Maximum cgroup
memory peaks were 326 / 281 MiB for hydration, 435 / 359 MiB for import,
and 831 / 826 MiB for restore (2-vCPU / 1-vCPU respectively).
One-vCPU runs were throttled in roughly 74–84% of quota periods; the larger
configuration ranged roughly 1–33%. Throttling frequency does not itself equal
the percentage of user-visible time lost.

The smaller shape has headroom for these individual workloads, but the measured
restore and update regressions reject a claim of unchanged latency from this
matrix alone. These tests do not include a provider turn, Codex children,
concurrent CLI work, or a complete large-vault query rebuild.

## CPU-only control and larger history

A single 1-vCPU / 6-GiB control produced hydration 3.134 s, incremental import
0.735 s, and median restore 2.515 s. Its peaks were 326 / 436 / 836 MiB.
This resembles the 1-vCPU / 3-GiB measurements and supports CPU quota, rather
than memory capacity, as the small-fixture constraint. A single control is not
an independent statistical certification.

The advertised 50,000-event benchmark initially exceeded the real 10,000-event
per-import limit. The fixture now seeds at most 8,000 events per call; the
50,000-event history uses seven valid canonical batches. This changes benchmark
setup only, without increasing the runtime ingestion limit.

| Large-history diagnostic | 2 vCPU / 6 GiB | 1 vCPU / 3 GiB |
| --- | ---: | ---: |
| Construct 50,000-event history | 72.49 s | 84.90 s |
| Twelve-event update | 9.76 s | 15.69 s |
| Update process CPU | 11.25 s | 14.78 s |
| Update identity-index wall time | 8.51 s | 11.21 s |
| Replay | 9.06 s | 15.68 s |
| Replay identity-index wall time | 8.73 s | 15.13 s |
| Disjoint session-cache hit | 0.67 s | 1.68 s |
| Maximum sampled event-loop delay | 8.62 s | 12.42 s |
| Cgroup peak | 838 MiB | 770 MiB |

Both runs passed canonical readback and matched semantic hashes, with no OOM.
These later individual runs encountered increased host contention. Their exact
size comparison is noisy, but substantial process CPU and long event-loop
stalls establish real work to investigate. A later profiling run of the same source completed the whole workload in
about 24 s and measured incremental/replay around 2.70 / 2.44 s, several times
faster than the earlier runs. The emulation/host conditions are nonstationary;
the 15-second values must not be presented as native production predictions.
Small import batches do not bound historical-index work. Profiling that owner
identified ledger validation, stable serialization, index copying, and garbage
collection as substantial work; tool fingerprinting was comparatively small.

Native Codex initialization, with no authentication/provider request, was
0.420 s versus 0.610 s median across three fresh subprocesses. An already
initialized config/read RPC took approximately 4.0 / 2.9 ms. The combined
probe/Node/Codex cgroup peak was about 73 MiB. These measurements exclude thread
start, inference, shell execution and child-agent working sets; local Docker
sandbox restrictions prevented the command-execution smoke.

## Larger encrypted restore

One stress container per shape restored an approximately 256.2-MiB encrypted /
640-MiB unpacked, 1,000-file fixture: one warmup plus three measured restores.
Both configurations passed all content verification with swap disabled and zero
memory max/oom/oom_kill events. Peak cgroup memory was 2,736 / 2,832 MiB.
Endpoint anonymous memory was 332 / 325 MiB, which does not establish the
composition of the earlier peak. Local fixture construction, server buffers and
page cache contribute to this peak.

Medians were 11.88 / 10.77 s; measured Node CPU was 14.04 / 8.47 s. The reversed
CPU/wall trend across shapes reflects unstable host/emulation conditions and
must not be interpreted as a one-vCPU speedup. This is memory/correctness stress
proof, not a stable sizing latency comparison.

## Background responsiveness approximation

A fully hydrated packaged runner shared its process with an actual synthetic
import or restore workload. A separate worker thread issued warmed loopback
HTTP probes, pausing 100 ms after each completed response and excluding five
warmup requests. This completion-paced sampling has coordinated omission: it
does not issue additional arrivals while a request is blocked. Its percentiles
are sampled RTT, not fixed-arrival or member-message latency evidence.
The bundled workload loads a separate module copy, and measurements include
fixture creation and verification as well as useful operations.

The 8,000-event workload had roughly 340 / 336 ms HTTP p95 and 1.05 / 0.91 s
maximum, with 533 / 529 MiB cgroup peaks. The 50-MiB restore workload had roughly
48 / 87 ms p95 and 70 / 182 ms p99, with 1,065 / 1,042 MiB peaks. Counts are
small and work phases differ; do not interpret the maxima as an exact production
import stall or subtract them from member-response latency.

## Foreground audit

- Private reply planning reads active/paused follow-up automations. The query
  validates every automation file, including archived history, before returning a
  small result. Reusing already parsed frontmatter and filtering before retaining
  and sorting removes duplicate work while preserving all validation. It does
  not remove the historical file walk.
- Dirty assistant context can attempt a 64-continuation-step rebuild before
  provider start. The budget bounds checks, not source bytes. The event visitor
  reads a bounded whole shard, then originally decoded and split all rows before
  an early yield. Retain archive verification and canonical source ownership
  when eliminating unvisited-line allocation.
- Query cache freshness can trigger a complete source hydration and projection
  rebuild. Snapshots deliberately carry the validated query SQLite cache to
  avoid that cold foreground cost. Removing it shifts work onto later queries.
- Existing warm Codex process reuse and foreground interruption must remain.
  The root, up to three resident children, CLI processes, archive tools, and
  filesystem cache all share the proposed limit.

## Query projection rebuilds

Real canonical imports and public query calls exercised schema-26 SQLite cold
construction, repeated indexed reads, and append/correction invalidation. Each
shape has one container per history size; hashes and row counts match. These
fixtures put many events in few source files and therefore underrepresent the
warm manifest walk for vaults with thousands of markdown files.

| Rebuild wall time | 8,000 events, 2 CPU | 8,000 events, 1 CPU | 50,000 events, 2 CPU | 50,000 events, 1 CPU |
| --- | ---: | ---: | ---: | ---: |
| Cold projection | 2.095 s | 1.963 s | 7.740 s | 9.008 s |
| Query after twelve appended events | 1.614 s | 1.708 s | 6.912 s | 8.639 s |
| Query after twelve corrections | 1.309 s | 1.682 s | 6.867 s | 9.679 s |

The 50,000-event projection contains 5,001 entity/search rows and grows to
50,012 metric rows. Its SQLite file is about 43.9 MiB; cgroup peaks were
1,122 / 838 MiB, with no OOM. Maximum event-loop delay was 6.816 / 8.934 s.
Returning only 50 rows does not bound an invalidated rebuild. This remains a
material foreground risk after the smaller allocation optimizations.

SQLite freelist counts were zero throughout the larger run; the smaller run
reached one free page. These fixtures do not support adding VACUUM or deleting
the persisted cache. Warm-read samples in this initial harness followed forced
GC outside the measured phase, which can still consume the same CPU quota
period; they are not normal steady-state latency estimates.

A subsequent maintained-harness stress run at 1 vCPU / 3 GiB used 50,000 metric
observations plus 25,000 notes. Its cache reached 112.7 MiB and cgroup peak was
about 1,017 MiB with no OOM. Cold, append-invalidated, and correction-invalidated
rebuilds each took about 9.8 s. Normal warm reads, with forced GC removed, had
5.5–5.7 ms medians; the ten samples included a 126-ms maximum. Freelist space
was only 19 of roughly 28,844 pages. This covers a larger cache in isolation,
still with only four source files and no resident Codex children.

## Measured optimizations

Each comparison below uses alternating baseline/candidate containers at 1 vCPU /
3 GiB. These are improvements within a shape, separate from the earlier shape
comparison. Correctness checks compare semantic hashes and canonical readback.

### Event-ledger allocation

Three pairs used a 61.9-MiB synthetic shard. Scanning verified bytes and decoding
only visited rows reduced RSS growth for a 64-check interrupted refresh from
124.1 to 62.3 MiB. Median process CPU fell from 79.8 to 43.3 ms. Its wall time
was noisy (67.6 to 74.0 ms), so this does not prove faster interruption.

A complete refresh fell from 532.7 to 355.5 ms process CPU and 536.6 to 314.9 ms
wall time. Maximum whole-run cgroup peak fell from 906 to 830 MiB. Full archive
integrity is still checked before any callback; only the unnecessary decoded
copy and unvisited-line allocations are removed.

### Identity-index allocation

Two pairs reused identical seeded 50,000-event histories. Reusing temporary
serialization tuples, skipping singleton selection work, and sharing immutable
owner sets reduced median incremental import CPU from 2,541 to 2,472 ms and
replay CPU from 2,238 to 2,148 ms. Maximum whole-run cgroup peak fell from 751
to 722 MiB. These are modest gains: multi-second scans and roughly 1.6-second
event-loop stalls remain in this allocation-only candidate.

### Snapshot creation

Three pairs archived a 256-MiB plaintext, 1,000-file fixture, yielding about
102.6 MiB encrypted. Connecting tar output directly to the compressor's input
removes Node's copy of the expanded archive. Median archive wall time fell from
1,630 to 1,396 ms, Node CPU from 1,159 to 944 ms, and whole-cgroup CPU from
1,587 to 1,371 ms. All three candidate rounds were faster and every archive
passed authenticated restoration and per-file content checks.

The change retains hashing, encryption, emitted-entry verification, child exit
checks, and failure cleanup. Whole-run peak and timer-lag measurements do not
establish a separate memory or foreground-response improvement.

### Follow-up automation queries

Three pairs queried 2,000 synthetic automation documents dominated by archived
history, with fifteen reads per variant. Reusing the parsed document and
filtering before retention/sorting reduced median process CPU from 268 to
235 ms and wall time from 276 to 247 ms. Maximum cgroup peak fell from 258 to
238 MiB. Selected rows and hashes match; malformed archived files still fail
validation even when the requested result limit has already been satisfied.

### Foreground interruption during sync

The service already polls foreground demand and aborts the active provider job,
but its signal previously stopped before snapshot import. Real-owner probes
confirmed that an already-aborted request still reached core and wrote an event.
The signal now flows through the existing importer and core execution options.
Ledger and identity-index preparation yield to native event-loop work at bounded
row intervals so timers and incoming I/O can deliver cancellation.

Cancellation before publication discards partial index state and releases the
canonical lock. The existing service requeues the same job without consuming
retry budget. Once publication starts, it completes and reports durable progress
even if the signal aborts. Focused tests exercise timer-driven interruption,
unchanged ledger bytes, lock release, canonical retry/replay, and cancellation
at actual publication entry. This does not bound synchronous normalization,
archive decompression, index copying, duplicate-group sorting, or query rebuilds.
The existing foreground polling interval remains 100 ms, and a request already
queued for the canonical lock waits for that owner before observing cancellation.

## Final assembled candidate

The final AMD64 diagnostic image is
`murph-container-efficiency-final-58acfe349f-ea7c7fb26a`, with image ID
`sha256:8438229226777d0395a794bbe36bf754999515dbc18d63ccbc8a3b02c111a3ff`.
Its production bundle was assembled from the corrected, verified working-tree
source; a manifest confirmed the relevant source stayed unchanged during
assembly. The tag identifies the baseline and candidate source digest. This
local diagnostic build preceded the scoped commit.

All seven assembled-candidate containers passed at 1 vCPU / 3 GiB:

- Three fresh packaged hydration samples: 3.510, 4.339, and 3.441 s; median
  3.510 s and maximum cgroup peak 285 MiB. These establish assembled
  compatibility, not a matched speed comparison with earlier host conditions.
- The 50,000-event import with a live signal passed canonical readback, replay,
  correction, and cancellation. A timer scheduled for 100 ms dispatched at
  103.79 ms; abort-to-return/lock-release was 3.45 ms. Seed ledger bytes stayed
  unchanged and retry/replay succeeded. Peak was 849 MiB. Whole-workload sampled
  HTTP maximum remained 873 ms, including setup and other import phases.
  Incremental import took 3.190 s wall / 3.175 s process CPU, and replay took
  3.183 / 3.193 s. These unpaired final samples include the live signal and
  additional instrumentation; they cannot establish a throughput regression
  against the earlier allocation-only pairs.
- Both the 8,000-event and large-shard context workloads passed semantic and
  timer-interruption checks against the final visitor. Full-refresh wall/CPU
  was 323 / 289 ms for 8,000 events and 1,031 / 978 ms for the 61.9-MiB shard.
  Those larger final CPU values triggered a further matched overhead check.
  Both timer probes stopped after 512 visits; timer lag was about 3.5 ms, but
  the large-shard operation took 285 ms total because the complete source read
  precedes the timer-armed scan.
- A warmed actual runner plus the real restore port processed a 256.2-MiB
  encrypted / 640-MiB plaintext fixture with 1,000 files. Warmup was 12.223 s;
  the single measured restore was 9.457 s with 8.366 s Node CPU. Every file
  verified and measured cleanup took 55 ms. Peak was 2,739 MiB, only 333 MiB
  below the proposed limit, with no memory max/OOM events. This includes local
  fixture/server/archive/file-cache overhead and warmed modules, but excludes
  provider turns and resident Codex children. No HTTP heartbeat was collected
  in this final capacity run; the earlier warmed HTTP evidence is separate.

Across the investigation, 112 task-owned containers completed: 104 successful
workload/proof runs and eight unsuccessful discovery probes caused by corrected
synthetic fixture assumptions or the local Codex sandbox restriction. No OOM
was observed. All owned containers were removed; the baseline and final images
remain available. No unrelated containers were stopped or removed.

## Native-yield throughput tradeoff

Follow-up comparisons used the same final source and preserved 50,000-event
seed, with three alternating containers per variant and no HTTP sampling.
Changing only signal presence increased median incremental import CPU from
3,057 to 3,366 ms (10.1%) and wall time from 3,023 to 3,376 ms (11.7%). Replay
CPU was essentially flat at 2,573 / 2,580 ms. Individual pairs varied, including
a reversed incremental result; this is a measured cost with uncertainty, not
evidence that all later differences were host drift.

Three matched large-context pairs with fast RSS sampling measured first-complete
CPU of 410 ms for the allocation-only visitor and 763 ms with cooperative
yielding. An additional pair with periodic RSS sampling removed still measured
402 / 731 ms for that phase; its repeated refresh measured 722 / 702 ms.
Sampling alone did not explain the difference. Cooperative cancellation worked,
whereas the allocation-only visitor exhausted the full shard before the timer
could run. The 64-check foreground refresh exits before the first native yield;
this throughput cost affects full refreshes.

A proposed increase from 256 to 1,024 physical lines between native yields was
rejected after two matched pairs: it did not improve full-refresh CPU and
increased median timer lag from 2.62 to 10.24 ms. Per-line cancellation checks
were unchanged. The retained visitor keeps the more responsive cadence.

A separate two-pair experiment increased only the three index-postprocessing
cadences to 1,024. Incremental CPU improved about 10%, but index time itself
improved only 3.4%, replay CPU worsened 3.5%, and the disjoint phase varied
substantially. That candidate was also rejected for lack of a consistent gain.
No cadence experiment changed the retained runtime or final image.

The cold seeded import probes provide an important cancellation limit: at the
retained cadence, a 100-ms timer dispatched at 132–238 ms, followed by 74–102 ms
to return and release the lock. Both preserved seed bytes and passed retry and
replay. These differ from the earlier warmed full-run result of 104 ms plus
3.45 ms; neither is a hosted message deadline or universal interruption bound.

The maintained context benchmark now records phase-boundary memory snapshots
and uses the shared cgroup peak, without periodic RSS sampling. This keeps the
final throughput method simple; it does not retroactively change or explain
the earlier measured values. Native AMD64 profiling is needed before turning
the emulated yield cost into a production CPU forecast.

## Rejected speculative optimization

Real tool-contract owners were measured in Docker using synthetic capabilities:

| Catalog | Tools | Schema bytes | Decorated declaration bytes | Median fingerprint, 1 vCPU |
| --- | ---: | ---: | ---: | ---: |
| Private direct, all capabilities | 40 | 46,075 | 161,225 | 4.36 ms |
| Entire exported catalog | 49 | 74,658 | 231,290 | 5.97 ms |

Three rounds of 50 calls preserved declaration and fingerprint hashes.
Best-case precomputation saved only about 3.4–4.5 ms per fingerprint.
Catalog objects and nested schemas are mutable; identity caching would hide
mutations currently observed by the contract. No cache was added.

## Cost interpretation

Cloudflare bills provisioned RAM and disk while a container runs, and actual
CPU use. At current marginal rates, 6 GiB costs $0.054 per running hour and
3 GiB costs $0.027. Actual CPU remains $0.072 per vCPU-hour consumed.
Longer running time can offset savings. Use a custom instance shape:
the named `standard-2` offering retains 6 GiB.

Sources: [Container pricing](https://developers.cloudflare.com/containers/platform/pricing/)
and [custom resource constraints](https://developers.cloudflare.com/containers/platform/limits/).
Fleet CPU percentiles alone do not establish per-message CPU demand or peak
memory, and their percentage denominator must be verified before translating
them into cores.

## Reproduction

Use [the core benchmark commands](README.md) for canonical import seeding and
[the query benchmark commands](../../query/bench/README.md) for SQLite rebuilds
and follow-up queries. The shared `scripts/container-resource-probe.mjs` preload
records cgroup memory, CPU throttling, OOM counters, and event-loop measurements;
its optional HTTP sampling has the limitation described above.

`apps/cloudflare/scripts/benchmark-workspace-restore.ts` also supports
`MURPH_BENCH_OPERATION=create`, `MURPH_BENCH_PLAIN_MIB=256`,
`MURPH_BENCH_BUNDLE_MIB=102`, `MURPH_BENCH_FILES=1000`, and
`MURPH_BENCH_ITERATIONS=3`. Its default remains restore. Each creation is
authenticated and verified through the existing restore port outside timing.

To reproduce context allocation and timer interruption from the checkout:

```sh
apps/cloudflare/node_modules/.bin/esbuild packages/assistant-engine/bench/context-refresh.ts \
  --bundle --platform=node --format=esm --target=node24 \
  --tsconfig=tsconfig.base.json \
  --outfile=.artifacts/container-efficiency/context-refresh.mjs \
  --banner:js='import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'

docker run --rm --platform linux/amd64 --network none \
  --cpus 1 --memory 3g --memory-swap 3g --pids-limit 128 --user 0 \
  -e MURPH_CONTEXT_SCENARIO=large-shard -e MURPH_CONTEXT_REQUIRE_PREEMPTION=1 \
  --mount "type=bind,src=$PWD/.artifacts/container-efficiency,dst=/bench,readonly" \
  --mount "type=bind,src=$PWD/scripts/container-resource-probe.mjs,dst=/resource-probe.mjs,readonly" \
  --entrypoint node \
  ghcr.io/cobuildwithus/murph-cloudflare-runner-base:node24.14.1-codex0.158.0-runtime1 \
  --import /resource-probe.mjs --expose-gc /bench/context-refresh.mjs
```

Other context scenarios are `small`, `events8000`, `shards80`, `experiments64`,
and `health-bodies`. The required timer proof needs a scenario with a populated
event shard. For live-signal device imports, use `MURPH_BENCH_SIGNAL=1` and
`MURPH_BENCH_ABORT_AFTER_MS=100` with a large history as documented in the core
benchmark README. Existing latency CI leaves that optional mode disabled, so
its current throughput gate does not exercise the new service signal path.

## Correctness and static verification

| Owner | Focused result |
| --- | --- |
| Core import/session, generic event import, ledger visitor/storage, health history, migration | 354 tests passed in eight files; final visitor/preemption batch passed 31 tests after error-preservation and read-boundary refinements |
| Assistant context and active experiments | 31 tests passed |
| Snapshot archive and interruption | 36 tests passed |
| Importer forwarding and Junction alias repair | 23 tests passed |
| Device-sync interruption/retry | 7 tests passed |
| Automation queries and memory/knowledge coverage | 15 tests passed |
| Resource probe | 4 tests passed; syntax checks passed |

Core, assistant-engine, Cloudflare, importers, device-syncd, and query typechecks
passed. Scoped core/query benchmark typechecks also passed. Documentation drift,
diff whitespace, and task-file privacy checks passed.

For the initial pre-PR candidate, `pnpm complexity:diff` was a **reported failure**: core mutation complexity
debt increases from 371 to 376 while its pre-existing maximum remains 135. The
added branches expose cancellation, original-error preservation, and the atomic
publication boundary in an existing large function. Parent review retained
those checks; no threshold, waiver, or helper introduced merely to relocate the
score. All other changed source files pass this guard, including the new
benchmarks. That initial candidate had not completed PR CI, external review, or hosted
canary verification. The follow-up above supersedes its complexity disposition.

## Remaining proof

Before a production sizing decision, require native AMD64 evidence and a hosted
canary covering accepted
message through provider start and accepted delivery, cold and warm paths,
large validated query caches, foreground interruption, and resident child/CLI
working sets. Historical production peak RAM and OOM attribution are separate
observability requirements.

Prioritize the remaining work in this order:

1. Reduce complete query rebuild work at the existing projection owner. Preserve
   canonical freshness and indexed-query correctness; the result limit currently
   does not bound preparation. The fixtures do not justify cache deletion or
   periodic VACUUM.
2. Measure real foreground requests during full device-sync jobs, including
   normalization, canonical publication, and the portions of index preparation
   that remain synchronous. Cooperative cancellation is a narrower guarantee
   than a latency deadline.
3. Measure native cold restore and startup with representative saved state and
   image loading. Container-local HTTP excludes those network and platform costs.
4. Capture peak cgroup memory and OOM events while the root, resident children,
   CLI tools, and background work overlap. The large local restore approached
   the proposed cap; isolated low-RSS workloads cannot certify this mixture.
5. Reconcile running duration, useful background work, standby, and repeated
   checkpoint work with the bill. Reducing provisioned RAM saves per running
   hour; slower work and additional starts can consume part of that saving.
