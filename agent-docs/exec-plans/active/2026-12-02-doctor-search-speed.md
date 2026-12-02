# Doctor search speed: rank from the indexes, read only the rows shown

Status: active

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

**Step 2 (after the sync).** Search reads in two statements inside one
read-only transaction. First the name windows return only index columns
(index-only scans). Then it ranks them in JS: name score and place exactly,
distance exactly where there are coordinates and at 0 where there are none (1.7%
of rows), and portal support as "a system the member has enabled", which is a
superset of support. Only the best 40 rows by that key are read in full, and
the exact ranking picks 20 from them. A row outside the 40 could only belong in
the top 20 if more than 20 rows ahead of it were overestimated (no coordinates,
or a portal entry that no longer resolves) and tied with it on everything
before; that is rare and only changes order among equals.

## Not doing

- A bigger database: 2 GB would still not hold the 3.5 GB table and indexes.
- Ranking in SQL: it would duplicate the name scoring.
- Clustering the table by surname: it helps only the surname-ordered windows.
