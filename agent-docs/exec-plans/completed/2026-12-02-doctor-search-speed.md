# Doctor search speed: rank from the indexes, read only the rows shown

Status: completed

## Why

The owner asked that doctor search stay really quick after the name work
(#5567-#5569). Search runs on every typed pause in Connect records, beside the
portal search. Measured on the live directory (PS-10: 1/8 vCPU, 1 GB RAM,
159 MB shared buffers, 2.5 GB heap, 1 GB of search indexes), server-side,
across 246 typed prefixes of 10 names, with and without a nearby box:
p50 41 ms, p90 183 ms, max 382 ms (573 ms with a cold cache).

Two costs dominate:

1. **Row reads.** Each search fetches every row its name windows find, up to
   600 ids, by primary key, and the heap does not fit in memory. A cold row
   costs about 0.6-0.9 ms: "jame" spent 180 ms reading 200 rows after 3 ms of
   index walks. Ranking keeps 20.
2. **A one-letter surname.** "john s" makes the first-and-last form walk every
   S surname for names containing "john" (65k index entries near a city,
   229 ms). Index walk times by surname letters typed, p90 / max:
   1 letter 108-242 / 281 ms, 2 letters 39-65 / 87 ms, 3 letters 12-24 /
   25 ms, 4+ letters 6-13 / 14 ms.

The functions (iad1) and the directory (PlanetScale us-east) share a region,
so a round trip costs about 1 ms; fewer rows read is the win, not fewer
statements. Typed searches from the iOS app send no location, so ranking ties
on name score are usually broken by "has a supported portal", which today
needs the row's portal candidates.

## Plan

**Step 1 (this PR, ships alone).**

- The first-and-last form needs a surname of 2+ letters. With one letter the
  name prefix ("john s%") still finds the exact first name.
- The importer writes `portal_systems`, a bitmask of the source systems a
  doctor's portal candidates use (Epic 1, athena 2, Oracle 4), from the
  directory entries it matched against.
- Both search indexes carry what ranking needs: the name index adds
  `normalized_last_name`, and both add `portal_systems` beside state, city and
  coordinates. The current query ignores both; a forced sync builds them.

**Step 2 (after the sync).** Search reads the name windows' index columns
first (index-only scans), then reads full rows in batches, best estimate first,
until the result is exact. Each estimate is an upper bound on a row's true rank:
name score and place are exact, a row without coordinates counts as at the
origin (the real ranking falls back to its ZIP centroid), and a portal in a
system the member has enabled counts as supported (the mask is a superset: every
candidate's system is in it, and an entry removed since the import only adds
bits). After each batch the read rows are ranked exactly; once the 20th of them
ranks ahead of the best estimate still unread, no unread row can enter the top
20, so the answer equals ranking every row. One batch is usually enough, so a
search reads about 30 rows instead of up to 600.

## Not doing

- A bigger database: 2 GB would still not hold the 3.5 GB table and indexes.
- Ranking in SQL: it would duplicate the name scoring.
- Clustering the table by surname: it helps only the surname-ordered windows.

## ReviewGPT outcome (PR #5570, round 1: findings)

- **Accepted, fixed in step 1:** `ensureDoctorDirectory` ran the index
  statements against the live table, and `CREATE INDEX IF NOT EXISTS` checks
  its columns before its name, so the first sync after this change would have
  failed with an undefined `portal_systems` (reproduced locally). It now
  creates only the extension and the empty table; publish builds the indexes
  on each loaded copy, as before. A Postgres test starts from the old table
  and indexes and refreshes through publish.
- **Accepted, step 2 redesigned:** a fixed 40-row read was not exact. One
  removed portal can inflate many rows' estimates at once, so a supported
  doctor could drop out. Step 2 now reads in batches until the top 20 are
  proven (above), which is exact under the same bounds.
- **Considered, not taken:** carrying portal candidate ids and ZIP in the
  indexes to rank exactly in one pass. On 3.6M rows that adds about 90 bytes
  an entry to each index (roughly +650 MB on a 1 GB RAM database), slowing
  every walk; the batched proof gets exactness without it.
- **Accepted as designed:** the one-letter surname cut loses "john a smith"
  for "john s" until the next letter is typed.

## As built

- **Step 1 (#5570).** One-letter surname cut; `portal_systems`; covering
  indexes; bootstrap creates only the empty table. The forced sync after it
  set `portal_systems` on exactly the 2,687,149 rows with portal candidates
  (Epic 1.85M, athena 2.10M, Oracle 155k). The name index grew from 354 to
  410 MB and the surname index from 382 to 410 MB; all pages are visible to
  index-only scans.
- **Step 2 (#5571).** `readDoctorDirectory(filter, choose)` reads the windows'
  index columns, then hands `choose` a reader for full rows in the same
  read-only transaction. Ranking estimates each row's best rank, reads 30 rows
  best first (then 60, 120 ...), and stops once the 20th exact row ranks ahead
  of the best unread estimate.
- **Measured on the live directory**, 274 typed searches (12 names, each
  prefix from two letters, with and without a nearby box), server-side. The
  old read ran second each time, on a cache the new read had warmed.

  | | p50 | p90 | p99 | max | rows read p50 / max |
  |---|---|---|---|---|---|
  | Before this plan | 41 ms | 183 ms | 342 ms | 382 ms | |
  | Step 1 only (one read, all rows) | 25.4 ms | 138 ms | 171 ms | 229 ms | 190 / 400 |
  | Step 1 + step 2 | 12.9 ms | 32.5 ms | 75.5 ms | 99.9 ms | 30 / 90 |

  All 274 searches returned the same top 20 as the old ranking.
Updated: 2026-12-02
Completed: 2026-12-02
