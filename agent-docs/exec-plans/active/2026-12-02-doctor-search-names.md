# Doctor search: short names, full names, typos and portal matches

Status: PR A (#5567) built and reviewed; PR B built (see "PR B as built").

## Why

A member could not find their own internist in Connect records. Their example,
anonymized here, has four separate causes:

1. **CMS stores the middle name as an initial.** The doctor goes by a middle
   name: think "Quinn Avery Marlow, MD", known as "Avery Marlow". The CMS
   Doctors and Clinicians file lists "Quinn A Marlow" with a blank credential.
   The NPI registry (NPPES) has the full middle name "AVERY" and the credential
   "MD". Searching "avery marlow" cannot find the row, because the SQL fetch and
   the scoring both need the word "avery".
2. **Short first names score zero.** The SQL first-and-last window already
   fetches "jonathan marlow" for "jon marlow", because it matches `LIKE '%jon%'`.
   But `doctorNameScore` needs every typed word to be a whole name word, so
   "jon" fails, the row scores 0 and it is filtered out.
3. **Suites break address matches.** CMS gives
   `["3200 Example Rd NW", "Suite 150"]`. The Epic directory entry for the
   health system whose MyChart the practice uses lists exactly that practice at
   "3200 Example Road NW", with no suite. `addressKey` already folds
   Road→Rd, but it keeps "ste 150", so the keys never match.
4. **Legal suffixes break practice-name matches.** The CMS practice is
   "Example Internal Medicine, P.C." and the directory facility is "Example
   Internal Medicine", so the names never compare equal. The doctor got no
   high-confidence candidate. Instead, 8 medium athenahealth guesses from
   hospital affiliations filled the 8-candidate cap, and the right portal was
   absent.

Typos ("avery marlw") and nicknames that are not prefixes ("bill" for
"william") also find nothing today.

## Current shape (merged #5557, #5559)

- The directory lives in its own PlanetScale Postgres. It is PS-10: 1/8 vCPU,
  1 GB RAM, autoscaling gp3. Web reads it through a read-only role, using
  pooled PgBouncer and a 4 s `SET LOCAL` statement timeout.
- A weekly GitHub Action (`clinical-doctor-directory-sync.yml`) streams the CMS
  file. It loads `clinical_doctor_directory_next`, runs `VACUUM (ANALYZE)`,
  builds two covering name indexes and swaps the copy in. The table is about
  3.6M rows: 1.64M NPIs and 341k distinct last names.
- Type-ahead search (`searchClinicalDoctors`, from 2 letters) walks each name
  form in index order (LIMIT 100), then ranks rows with `doctorNameScore` and
  returns 20.
- The explicit lookup (`lookupClinicalDoctor`) runs when type-ahead has no
  high-confidence portal. It calls context.dev web search with a sanitized
  name, gated by `externalSafe`, rate limited per member (3/min, 10/day) and
  cached 3–14 days in `clinical_doctor_lookup_cache` on the primary database.
- Precedent for typo repair is `game/progress/place-fix.ts`. Deterministic
  search finds close spellings. Then one OpenAI Decisions `choice` on
  `gpt-6-luna` picks which one the person meant, or `none`, with a 0.6 bar,
  a 4 s timeout, 30 a day per member, and any failure treated as a miss. Luna
  can only pick something we already have. The Decisions API only answers
  `predicate` and `choice`, so it cannot write a name, which is why the pattern
  is "deterministic candidates, Luna picks".

## Design

### 1. Portal matching (import time, `doctor-matching.ts`, `provider-display.ts`)

- **Building key.** Add `buildingKey`, which is `addressKey` with secondary
  units removed: `ste|suite|unit|apt|#|fl|floor|bldg|building|rm|room` plus the
  token after it, and any street line that holds only a unit. Index each
  directory facility under its exact key and its building key.
  - A doctor's exact key matching a facility is `cms_address` / high, as today.
  - A building-key match is `cms_address` / high when the directory facility
    has no unit, because it lists the whole building.
  - It is medium when both sides have units and they differ, which is the
    shared medical office building case.
- **Legal suffixes.** Before comparing practice and facility names, drop
  trailing legal-entity words on both sides: `pc, p c, pa, pllc, llc, llp, lp,
  inc, incorporated, ltd, corp, corporation, co, sc, s c, psc, apc, apmc, md,
  do`, plus a leading `the`.
- **Direct evidence wins.** If any `cms_address` or `cms_org_name` candidate
  exists, drop `cms_facility_affiliation` candidates. Privileges at a hospital
  are weaker evidence, and here they crowded the real portal out of the cap.

### 2. Full names and credentials from NPPES (import time)

- The workflow downloads the monthly NPPES V2 full file
  (`NPPES_Data_Dissemination_<Month>_<Year>_V2.zip`, 1.13 GB) and streams
  `npidata_pfile_*.csv` with `unzip -p` into the importer, using a new
  `--nppes` input.
- The importer makes three passes:
  1. Read the CMS file's NPI set (1.64M).
  2. Stream NPPES and keep, for those NPIs only, first, middle, last, suffix
     and credential.
  3. Load as today.
- Naming rules:
  - Use the NPPES middle name when the CMS middle name is empty or is a single
    letter that matches the NPPES middle name's first letter.
  - Fill a blank CMS credential from NPPES.
  - `normalized_name` and `display_name` use the result.
  - CMS stays the source of truth for practice, address and specialty.
- `sourceVersion` includes the NPPES file hash, so a new monthly file reloads
  the directory.
- An NPPES download or parse failure fails the import, and the live snapshot
  stays. A CMS-only fallback would flip names back and forth between weeks.
- Memory on the runner: the NPI set plus about 1.64M small records stays under
  1 GB. The runner has 16 GB.
- Not in scope: adding clinicians who appear only in NPPES (non-Medicare
  clinicians such as many pediatricians). That is a coverage expansion with its
  own size and disk budget. NPPES "other name" aliases (former or maiden
  names) are also out of scope, because they need another index.

### 3. Short names (query time, `doctorNameScore`)

- A typed word of 2+ letters that is a prefix of a name word counts as a word
  match. Whole-word matches keep score 3 and prefix matches score 2, so
  "jon marlow" finds "jonathan marlow" but ranks below an exact "jon marlow".
- The SQL needs no change: the first-and-last window already uses `%word%`.

### 4. Typos and nicknames (query time, the place-fix pattern)

- **Where.** Only in the explicit lookup (`lookupClinicalDoctor`), before the
  paid web search, never per keystroke. The member is already asking "find my
  doctor", and that path already has a per-member allowance and a cache.
- **Trigger.** All of these must hold:
  - `externalSafe` is true.
  - The typed name has 2+ words.
  - The last word has 3+ letters.
  - Type-ahead found no row scoring 3+.
- **Candidates, deterministic, on the directory database:**
  - Publish builds a small `clinical_doctor_last_name (last_name text primary
    key, doctors int)` table: 341k rows with a `gin_trgm_ops` index, about
    30 MB, swapped alongside the main table.
  - Pick the 5 last names most similar to the typed last word
    (`similarity >= 0.35`, exact first). Then pick up to 12 distinct
    `normalized_name` values with those last names, ranked by `similarity` to
    the typed name. The equality filter uses the last-name index.
  - All of it is one statement inside the same 4 s read transaction.
- **Pick.** One Decisions `choice` on `gpt-6-luna`:
  - It asks: which doctor name did they mean by "<typed>"? Pick none unless the
    typed name is a misspelling, nickname or short form of that name.
  - Choices are the up to 12 names, each with specialty and city/state for
    context, plus `none`. The bar is 0.6, the timeout 4 s, and the allowance
    30 a day per member, under its own rate-limit key.
- **Use.** If Luna picks a name, run the normal local search for it, put those
  rows first, and skip context.dev when one has a high-confidence portal.
  Otherwise continue to the web search as today.
- **Cache.** Store the pick, or `none`, in the existing
  `clinical_doctor_lookup_cache`, under a `doctor-name-v1` hash of the
  sanitized name, for 14 days. It holds no member data.
- **Egress.** Only the typed name and public CMS names, specialties and cities
  go to OpenAI. No member id, ZIP, location or portal state. This is the same
  boundary as context.dev.
- **Nicknames.** "bill marlow" finds "william marlow" because the last name
  "marlow" is exact. Its doctors' names are the candidates, and Luna knows bill
  = william. No static nickname table.

## Rollout

1. One PR covers Web and the importer. Web works with or without the new
   last-name table: if it is missing, the typo step returns no candidates and
   lookup goes straight to the web search.
2. After merge, dispatch the sync with `force=true`. That brings the NPPES
   names, the last-name table and the fixed portal matches.
3. Verify on the live directory. The anonymized example from the Why section
   gets the right Epic portal as high, and "avery marlow" finds it. "jon
   marlow"-style prefix queries surface the right rows. A typo query gets
   corrected through lookup.
4. Disk: the extra table and index are about 30 MB. The swap still holds two
   copies plus WAL. The disk grew past 10 GB after the 12-02 read-only event,
   so it has headroom.

## Tests

- Matcher unit tests: suite vs no suite, units that differ (medium), legal
  suffixes, affiliation candidates dropped when direct evidence exists.
- Importer: an NPPES fixture CSV merges the middle name and credential; a
  missing NPPES input fails.
- Scoring: prefix words rank below whole words.
- Postgres test: the last-name table and its trigram candidates build and
  swap under stable names.
- Lookup: a mocked Decisions response, a pick rerunning local search and
  skipping the web search, `none`, malformed answers, timeouts, the allowance,
  the cache, and no egress when `externalSafe` is false.

## Questions for review

- Is "high when the directory facility lists no unit" safe in big medical
  office buildings, or should every building-only match be medium?
- Is explicit lookup only (no keystroke LLM) the right trigger?
- Is failing the import on an NPPES problem better than a CMS-only fallback?
- Anything simpler, or anything that could be deleted instead?

## ReviewGPT outcome (12-02, round 1: revise)

All seven findings accepted:

1. Building-only match is always medium. The directory has a counterexample:
   one entry lists a building without a unit, while another portal lists a
   suite in that same building. Practice-name plus city evidence promotes to
   high through the existing `keep`. `addressKey` stays unchanged because it
   builds stable office ids. The building key reuses the unit grammar in
   `provider-display.ts`.
2. No blanket affiliation drop. The sort becomes confidence, then direct
   before affiliation, then id. Runtime eligibility stays the owner.
3. Lookup composes the internal local ranking (original and corrected) with
   web discoveries, dedupes by id and hydrates member state once. An accepted
   correction also feeds the web query and its snippet gate.
4. The cache stores only completed, parsed Decisions outcomes. The key hashes
   the input, the candidate descriptions and the prompt version. The value is
   the chosen normalized name, checked for membership on read.
5. The office-request key uses the NPI instead of the display name when a
   doctor has no practice name. Production has 0 office-request rows
   (checked 12-02), so no stored-key migration is needed. Recheck before merge.
6. The scorer matches a typed single letter against a name word, surname
   anchored and ranked below whole words, so "quinn a marlow" still finds the
   enriched "quinn avery marlow".
7. The importer takes the NPPES zip path: it hashes the archive, streams the
   `npidata_pfile` member through `unzip -p`, and requires exit 0, the
   expected header and a minimum enrichment count before any load. The
   surname table is staged and swapped in the same transaction as the
   directory.

Also adopted: an indexed trigram `%` predicate with a verified plan, following
`product-labels.ts`; legal-suffix stripping shared with the pure part of
`lookupName` in `import-context-dev-provider-logos.ts`; role and pg_trgm checks
on the real directory database.

## Split

- PR A: matcher (1, 2), scoring (prefix and initials, 6), NPPES names and
  credentials (7, without the surname table), office key (5).
- PR B: typo and nickname repair: surname table, Decisions pick, lookup
  composition (3) and cache (4).

## PR A as built

- `buildingKey` drops a unit only where it stands alone (start of a line or
  after a comma, run-in units already split by `cleanStreetLines`). A street
  that is nothing but a unit gives no building key.
- Legal suffixes: `withoutEntitySuffix` in `provider-display.ts`, shared with
  the logo script's `lookupName`. Both sides of every name comparison use it.
- Scoring: with two or more typed words, every word may be a prefix of a name
  word (initials included) when the typed surname starts the doctor's surname.
  That scores 2, below whole words (3). The SQL first-and-last window now takes
  a surname prefix (`normalized_last_name LIKE 'marl%'`), so "jon marl" works
  while typing. Live directory, worst cases (single-letter surname, rare first
  word): 75-270 ms, all index-only.
- NPPES: the fetch script finds the one monthly V2 archive on the CMS NPI files
  page (single-quoted links) under the same `*.cms.gov` allowlist. The importer
  reads only the first 11 quoted columns of each line with one anchored regex:
  91 MB/s on the weekly file, ~3 min for the 10 GB monthly CSV. Coverage is
  measured on NPIs found, not names kept, and must reach 90%.
- Memory: V8 keeps a regex capture of 13+ characters as a slice of its whole
  decoded chunk. The first full dry run hit the 4 GB heap limit in the NPPES
  pass. Kept fields are now copied into their own strings, and NPIs with
  neither a middle name nor a credential are not kept.
- Without `--nppes` (local runs, tests) names stay exactly as CMS gives them.
  The workflow always passes it.
- Probe on the real files: the anonymized example becomes "Dr. Quinn Avery
  Marlow, MD", and the health system's Epic portal is its top candidate at
  high confidence. Two other tenants of the building follow as medium.
- Prod office-request rows: 0 again on 12-02 before the PR.

## PR B as built

- Surname table: `clinical_doctor_last_name (last_name primary key, doctors)`
  with a GIN `gin_trgm_ops` index, built from the loaded copy at publish and
  swapped in the same transaction as the directory. A failed load drops both
  copies. `pg_trgm` is installed `WITH SCHEMA public` by the importer (its role
  may create it; checked in a rolled-back transaction on 12-02), and every use
  is schema-qualified, so per-test `search_path` schemas work too.
- Candidates: one statement, trigram `%` on the surname table (bitmap scan on
  the GIN index), then an index-only walk of the chosen surnames on the
  last-name index. On the live directory with a temporary surname table: the
  table builds in 6 s at 34 MB; queries take 40-95 ms ("jonh smith", "bill
  smith" in GA, "maria gonzales").
- Cache: the lookup cache's `status` is constrained to matched /
  unsupported_office / not_found, so a pick stores as `matched` and none as
  `not_found`. No migration. The hash input differs from web lookups
  (`doctor-name-v1` plus candidates), so the two never collide.
- Lookup: `rankClinicalDoctors` returns local rows without member state;
  `hydrateRankedDoctors` reads member state once for the final list. The
  correction runs only when no local row scored 3+ (a whole-word match).

## PR C as built

A live check after PR B found two gaps, fixed in PR C.

- A pick was one doctor's full directory name, so a misspelled first and last
  name searched for that one person instead of everyone with the name. The
  answer now corrects the typed name's spelling against the picked doctor:
  each typed given name becomes the given name it spells (exact, a start, or
  one or two edits, never a bare initial), else the one in its place (a
  nickname), and the surname becomes the directory surname, returned whole so
  several-word surnames search as one. Doctors that give the same correction
  pool their probability against the 0.6 bar. A correction equal to the typed
  name is none. The prompt version is `doctor-name-v2`, so v1 picks in the
  cache are not reused.
- Trigrams miss swapped letters in short surnames: on 80 sampled surnames only
  23 swaps reached similarity 0.35, against 80 of 80 dropped letters. The
  candidate query also looks up every one-edit spelling of the typed surname by
  exact key on the surname table's primary key (about 400 keys for a long
  surname) and keeps the 20 with the most doctors. A surname can have dozens
  of one-edit neighbours; on 120 sampled surnames the right name was reachable
  for 84-97% of typo kinds with 5 kept and 98-100% with 20, at the same speed
  (31 ms average, 64 ms worst).
- End to end with Luna on 25 sampled doctors per kind, one per surname:
  dropped letter 24/25, swapped letters 25/25, nickname 23/25 (one none, one
  other name). In earlier runs every miss was a candidate miss: Luna picked
  the right name whenever it was offered. Slowest Luna answer 249 ms.
