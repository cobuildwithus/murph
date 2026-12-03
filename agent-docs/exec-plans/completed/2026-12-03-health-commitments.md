# Health page commitments: ideas, weekly goals and reminders

Status: completed
Created: 2026-12-03
Updated: 2026-12-03

## Goal

The Health page leads with what the member has committed to this week. Murph
suggests ideas, each one step up from where the member is now. The member
starts one from a full-screen plan, and can let Murph text them on Mondays, and
on Thursdays when they are behind. Each commitment shows its week, the number
it watches, and how that number moved since it started. Friend games stay first
in This week. Needs work and Healthy move below. (Owner direction 12-02/12-03,
Paper mock rounds 1-7, round 7 option 3 "open spots in This week" chosen.)

## Success criteria

- `GET health/you` returns `ideas` (ordered, not started, not snoozed; each
  with the Monday and Thursday texts `reminderText` would send, for the
  reminders ask) and commitment rows in `thisWeek` after friend games. The fixed target rows and
  Working on rows are gone from This week.
- Start, Not now, Done today, Make it easier, Pause, Stop and reminders on/off
  work end to end from the iOS app against a local server.
- A row's detail page shows this week by day, past weeks, the watched number
  with its chart and its change since the start.
- Reminders queue an exact Murph text on Monday 9:00 local, and on Thursday
  9:00 local only when a commitment is behind, through the existing assistant
  notification mailbox path with the same route and proactivity guards as age
  texts.
- Unit tests cover week counting, step-up, the read assembly and the reminder
  text; route tests cover auth, validation and the active cap.

## Scope

- In scope: Postgres tables, catalog, bundle facts, read assembly, write
  routes, the reminder cron, the iOS page and full-screen flows, deletion of
  target and Working on rows from the Health page.
- Out of scope (later): logging by text to Murph, inviting a friend, the end of
  four weeks (keep, change or stop), sharing results beyond the system share
  sheet, putting commitments on the public profile, folding the profile's
  Working on into commitments.

## Design

### Catalog (code, `health-you/commitments/catalog.ts`)

| key | title | counted by | weekly goal | step-up | watches | priced by |
| --- | --- | --- | --- | --- | --- | --- |
| zone2 | Zone 2 cardio | moderate-zone workout minutes | minutes | last week +15, round 5, 30..300 | resting HR | active minutes |
| runs | Runs | running workouts | sessions | last week +1, 1..5 | resting HR | active minutes |
| strength | Strength | completed lifts | sessions | last week +1, 1..3 | none | lifting |
| steps | Daily steps | days at or over a threshold | 5 days | threshold = 2-week median +1k, round up to 1k, 5k..12k | daily steps | steps |
| bedtime | In bed by 11 | nights asleep by 23:00 | nights | last week +1, 3..7 | sleep | none |
| noDrinks | No drinks on weeknights | tap | 3 nights | fixed | sleep | none |
| glasses | Red light glasses | tap | 4 nights | fixed | sleep | none |
| sauna | Sauna | tap | 2 sessions | fixed | resting HR | none |
| daylight | Morning daylight | tap | 4 mornings | fixed | sleep | none |
| breathing | Breathing | tap | 4 days | fixed | HRV | none |

An idea is offered only when the member's data can count it (watch-counted
ideas need that data in the last 28 days), when it isn't already met (for
example strength on 2+ days in 3 of the last 4 weeks), and when it isn't active
or snoozed. Unpriced ideas say what they are for ("For sleep").

### Storage (Postgres; the idea and goal sealed, dates in the clear)

- `health_commitment`: id, member_id (cascade), idea_key (member-keyed
  `health-idea` lookup; a partial unique index holds one active row per idea),
  spec_encrypted (idea, goal, threshold, priced weeks, sealed with the
  `health-post` member key), started_on, paused_until, stopped_at, created_at.
  At most 6 active, checked under the member row lock.
- `health_commitment_day`: commitment_id, date. Tap logs only.
- `health_idea_snooze`: member_id, idea_key, until. Not now hides an idea for 14 days.
- `health_commitment_reminder`: member_id, next_at, asked_at. A next_at means
  on; a row without one means the member said no; no row means not asked.

Commitments reveal health behaviour, so they follow the invariant for new
private content: sealed before the first write. Progress and watched numbers
are computed from the private view and never stored. Settings export and
account deletion cover all four tables.

### Facts in the sealed You bundle (rebuilt with the replica, daily)

182 days of: daily steps, resting HR, sleep minutes, HRV; lift dates; running
dates; moderate-zone minutes by day; bedtime minute by night. Plus each idea's
step-up (last week, next goal) and priced weeks. Pricing uses the engine's
existing `targetHeadline` swap (as Needs work's gain does) with an unrounded
age, weeks = (age now - age at the step) x 52, shown when at least 1.

### Read

`thisWeek` = friend games, then commitments built at read time from the
bundle facts + commitment rows + tap days + today. A paused commitment shows
as paused. `ideas` = catalog order filtered as above. Commitments read live, so
Start shows at once without rebuilding the bundle.

### Writes (all under `api/game/v1/health/you/`, Health You gate, rate limited)

- `POST commitments` `{ idea }` starts at the server's step-up and priced weeks.
- `POST commitments/{id}` `{ action: done|undo, date }` (today or yesterday,
  tap ideas only), `{ action: easier|pause|resume|stop }`.
- `GET commitments/{id}` the detail.
- `POST ideas/{key}` `{ action: "later" }` snoozes 14 days.
- `POST reminders` `{ on }`.

### Reminders

A 5-minute cron (`/api/internal/health/commitment-texts/cron`) drains up to
20 due `health_commitment_reminder` rows, claims each slot by compare-and-set
on next_at (moving it to the next Monday or Thursday 9:00 local), reads the
current view (rebuilding it if behind, as the age text does), builds an exact
text and queues an assistant notification with `require_send_exact_text`. The
send path is shared with the age text (`direct-text.ts`): direct thread, Linq
or Telegram, Linq proactivity pause, runtime access, and a fence that the
member hasn't turned texts off. A slot more than 6 hours late is skipped. No
active commitments, or nothing behind on Thursday, means no text. Watch-counted
numbers older than a day are left out of the text.

### Deleted

`ownTargets` and Working on rows in the Health page's This week, and the sealed
Working on preview the Health read computed for them (the profile's Working on
stays). iOS drops the target and Working on row kinds.

## Constraints

- Server ships first, then the iOS build (no old-build compatibility, owner
  11-10). The view stays decodable by the current build: new kinds are skipped
  by its lenient decoder.
- No member text without their in-app yes.
- Defensiveness budget: validate at the route, trust types inside.

## Risks and mitigations

1. Risk: Weeks promised from a long-run association read as a guarantee.
   Mitigation: "younger if you keep it", from the same model call as Needs work.
2. Risk: Reminder texts to someone who paused Murph or left.
   Mitigation: same guards as age texts; no text without an in-app yes.
3. Risk: Bundle grows. Mitigation: 182 days x 4 series and short date lists.

## Decisions

- Postgres over vault experiments: vault writes are async (Start would not show
  at once) and would span contracts, runtime and replica. Games already live in
  Postgres; owner wants games and commitments to merge later.
- Plan-level ReviewGPT skipped (owner 12-03: only for very large plans); the
  PR round runs.
- Exact reminder text over a Murph-written one: cheaper, testable, and the
  reply still lands in the member's Murph thread.

## Verification

- `pnpm --dir apps/web exec vitest run src/lib/health-you`
- `pnpm --dir apps/web typecheck`
- Local server + iOS simulator: start, log, change, stop, reminders.

## As built

- `commitments/page.ts` builds the rows, ideas and detail page with no storage,
  so the golden generator (`scripts/health-you/views.ts`) writes real output:
  `you-complete.json` carries a commitment row, ideas and `reminders`, and
  `commitment.json` a goal page. The iOS app copies these byte for byte.
- Make it easier names the whole next goal ("Red light glasses on 3 nights",
  "1 run a week"); Share reads "Red light glasses on 2 of 4 nights this week".
Completed: 2026-12-03
- ReviewGPT round 1 (PR #5592): the weekly texts' key prefix
  `health-commitments:v1:` is registered as a model-free notification, so a
  member who has used up their AI allowance still gets them. The old weekly
  bedtime target and the unused input-availability projection are deleted. The
  Settings export reads goals from `commitments/export.ts`, which stays clear of
  game auth.
