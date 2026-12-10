# Clinical Records Intake

Last verified: 2026-12-02

See the [hospital connector expectation matrix](../references/clinical-connector-expectations.md) for test ownership and gaps.

## Product outcome

Murph can send a member a short records-connect link, let them find a likely
Epic organization by provider, facility, city, state, or postal text, complete
the provider's own SMART-on-FHIR sign-in, and import the authorized record
families into the member's encrypted vault. The common path asks for no portal
password inside Murph and no manual file download.

The default Epic policy uses 25 queries (one Patient read and 24 searches) across 16 resource families, including
labs, reports, medications, allergies and other chart records. Hospital-approved
imports are behind a default-empty provider flag and use a separate Epic client.
The broader catalog has 40 queries across 17 families. Supported facts
become canonical records; other evidence remains raw. Each import is bounded. App and browser connections request ongoing access wherever the registration and portal support it. The portal records the member’s chosen access period.

This first release is an Epic SMART foundation, not a TEFCA/QHIN replacement.
It does not claim nationwide identity matching, discover every organization a
person has visited, connect email, or retrieve records from a provider that
does not expose a compatible patient-facing SMART endpoint.

### Standard clinical measurements

The FHIR importer maps standard LOINC height, BMI, head circumference, oxygen
saturation, weight, temperature, blood pressure and rate measurements into the
canonical measurement surface. It preserves source values and accepted units
(including inches, grams and Fahrenheit) and source revision/evidence identity.
Equivalent oxygen-saturation codings in one observation produce one measurement.
Incompatible units, ambiguous values and missing comparable revisions retain
their existing explicit review/retraction behavior. These mappings do not
change acquisition scope; new retrieval plans independently request lifetime history.

### Hospital history and source notes

Supported allergies, conditions, medication requests/statements/dispenses,
encounters, procedures, immunizations, family history, care plans/teams, goals,
devices and service requests become dated, source-versioned notes. The notes
retain readable labels, source statuses and selected structured clinical details
with raw evidence links. Rendered object keys use deterministic recursive ordering;
array order and field values remain meaningful for source-revision conflicts.
These notes do not overwrite member-confirmed registries,
activate provider goals or treat prescriptions/dispenses as doses taken.
When an exact clinical date is unavailable, the note explicitly identifies its
source-update date rather than presenting it as the clinical event date.

Inline clinical note text beyond 4,000 characters uses existing ordered note
sections (up to 50 sections of 12,000 characters) with Unicode-safe boundaries.
Oversized or invalid evidence remains explicitly held. Provider withdrawals
and conflicting revisions retain the existing revision checks.
Linked Binary acquisition and document enrichment have separate owners from
these deterministic retained-snapshot mappings.

### Structured recovery from retained records

After deterministic import, eligible retained FHIR source notes can receive a
bounded background Luna extraction. The original raw resource and source note
remain in the vault. The same document-enrichment workflow validates proposed
labs, measurements and history, writes accepted facts with source evidence,
and resumes frozen results without asking the model again. A corrected or
withdrawn source retires its older extracted facts.

Structured source-fact notes retain category, question or label, value, explicit
unit, status, subject, coding and qualifiers. These include questionnaire answers,
scores, exam findings, social and family history, medication orders, procedures,
immunizations, encounters and care plans. The note's timestamp dates its source
statement; a null clinical date remains unknown. Missing units are not inferred,
and historical orders never establish medication use or an active diagnosis.
`clinical-note import-json` and `show` expose the same canonical fields.

RTF text is eligible for background extraction. Long text continues through
bounded overlapping windows. Unreviewed embedded images, unsupported formats,
ambiguous evidence and saturated extraction limits remain explicit coverage
holds; safely supported sibling facts still import.

Already structured records need no model call. Records held for unsafe status,
modifiers, ambiguity or missing import prerequisites stay held. Extraction may
recover some facts while leaving others unresolved; it does not establish
complete chart coverage. Existing imports are not silently rewritten: new
retrieval batches admit their eligible records through the ordinary import path.

## Companion API

Companion Apple Health uploads retain the patient-bound R4 resources that HealthKit supplied. The importer counts legacy releases separately and uses hospital dates and revisions. The native release is held until Web and the serving runner implement verified cross-source presentation. [Apple Health intake contract](../exec-plans/completed/2026-12-01-apple-health-clinical-records.md)

Within a member vault, a completed direct SMART retrieval can corroborate an Apple resource's explicit issuer, patient, case-sensitive resource identity, revision and original content. Object key order is insignificant. Array order, numeric tokens and clinical modifiers are significant. Ambiguous or uncorroborated copies retain their source identities. Original-token proof starts with newly pinned hosted retrievals. A future completed retrieval can supply evidence for an existing physical parent, including an Apple resend that first supplies an issuer.

The clinical receipt retains both evidence locations, their integrity bindings and the import's outward counts. Default vault, assistant and Browser reads show the direct parent. A subsequent direct correction, withdrawal or reinstatement governs that presentation. An exact lookup through the old Apple ID shows the direct fact with labelled physical source detail. Edits and deletes operate on the requested physical event. Explicit raw vault inspection retains each source. Direct document enrichment continues to follow its existing source parent.

The companion and CLI render the same printable medical summary. Generation 24 stores bounded label and detail cells, condition status groups, and lab table cells in the labs shard. The PDF prioritizes flagged results and shows up to six additional results. Only results explicitly marked in range by the lab count toward the in-range footnote. Clinical history comes from typed records and embedded FHIR resources. Vitals come from measurement events. The print date uses the member’s time zone when known and UTC otherwise. The embedded fonts support the micro sign in units. Characters outside their coverage, including many non-Latin scripts, can appear as boxes or be lost when copying text.

The iOS app uses bearer authentication under `/api/clinical-records/companion`.

| Method and path | Body | Response |
| --- | --- | --- |
| GET `summary-pdf` | — | Inline `application/pdf`, `Cache-Control: no-store`. Empty records return 404 `SUMMARY_EMPTY`. A missing, stale or older publication schedules a refresh and returns retryable 503 `SUMMARY_NOT_READY`. An invalid summary leaves the other lab rows readable and requests a refresh on export. Unexpected read or render failures use the logged clinical 500 response. The bearer session and health-data consent are checked again before release. |
| GET `sources` | — | `{ sources, canAdd, messageMode? }` |
| POST `providers/search` | `{ query?, near?: { lat, lon }, providerId? }` | `{ providers: [{ id, name, place, logoPath?, matchedFacility?, sharedPlaces?, possiblyIncludedThrough? }], doctors }`, up to 20 each; an absent `query` is empty; a `providerId` returns only that portal's grouped row and no doctors, or nothing when the id is unknown, gone or off for this member; `query` is then not searched |
| POST `providers/doctor-lookup` | `{ query, city?, state?, near? }` | `{ ok: true, status, doctors, fallback }` |
| POST `providers/office-requests` | `{ doctorDisplayName, matchSource, npi?, practiceName?, city?, state?, postalCode?, websiteUrl? }` | `{ ok: true, requestId, alreadyRequested, requestedAt }` |
| POST `start` | `{ providerId, appReturn }` | `{ authorizationUrl, completionProof }` |
| POST `complete` | `{ query, completionProof }` | `{ outcome, sources, canAdd, messageMode? }` |
| POST `sources/[id]/remove` | — | `{ sources, canAdd, messageMode? }` |
| POST `message-preference` | `{ mode }` | `{ messageMode }` |
| GET `processor-approvals` | — | `{ processors: [{ id, name, purpose, version, approved }], alsoUsed: [{ id, name, purpose }] }` |
| POST `processor-approvals/[id]` | `{ version, approved: boolean }` | `{ processors: [{ id, name, purpose, version, approved }] }` |
| POST `lab-results` | raw PDF, JPEG or PNG bytes; header `Idempotency-Key: <UUID>` | 202 `{ accepted: true, duplicate }` |

`lab-results` sends one lab report to Murph as if the member had texted it.
Web types the file from its bytes, ignoring the declared content type, stages
it encrypted and appends a turn with the line "Here are my lab results." on the
member's direct route. Murph reads it through the ordinary inbox attachment
path and replies there. On iMessage and Telegram the turn joins the member's
texted conversation; on email it starts a new one, as a new email does. The app
sends photos as JPEG because Murph cannot read HEIC. The cap is 4 MiB because
Vercel's request body limit is 4.5 MB; the app offers texting for larger files.
A member can send 20 files an hour. A retry with the same key and file returns
`duplicate: true` and sends nothing again. Bearer and launch consent failures
use the shared companion errors. Otherwise: 400 `LAB_FILE_UPLOAD_INVALID`
(missing or non-UUID key), 409 `LAB_FILE_DIRECT_ROUTE_REQUIRED`, 413
`LAB_FILE_TOO_LARGE`, 415 `LAB_FILE_TYPE_UNSUPPORTED`, 422
`LAB_FILE_DEDUPE_CONFLICT` (key reused for a different file), 429
`LAB_FILE_RATE_LIMITED` and 503 `LAB_FILE_STORAGE_UNAVAILABLE` (storage is down
or not set up); 429 and 503 are retryable.

On a start response requiring named approval, the app fetches the current list,
displays one tick per named company and sends one decision per request. It
joins the names and purposes from `alsoUsed` in one sentence on that screen
and retries start after the final approval. Older clients can ignore the extra
field. A missing route on an older server leaves the feature unavailable.
Send the displayed version, including on withdrawal. A stale version returns
409 `CONSENT_DOCUMENT_VERSIONS_STALE`. A retired or unknown id returns 404 `CLINICAL_RECORD_PROCESSOR_NOT_FOUND`. Reads ignore its ledger scope. Either decision requires a current native
bearer. Withdrawal remains available after product access lapses. Neither
decision changes the medical-record message setting. Withdrawing health consent
still turns that setting off and blocks further grants until reconsent.

The asymmetric registration checks every current notice before SMART discovery,
before callback token exchange and again under the member lock before saving the connection. Missing approvals
return 403 `CLINICAL_RECORD_PROCESSOR_APPROVAL_REQUIRED`. The saved profile bit
governs daily admission and transport even after the start selector changes.
Legacy profiles keep their current admission rules.

For the replacement registration, the owner attests that each member approves
sharing with each entity individually. OpenAI alone requires that approval.
It reads records to organize them and answer questions. Hosted inference goes
directly to OpenAI, including retries. The four helpers receive what Murph
sends when it uses those features, usually because the member asked. No code
limits them to turns the member started; the owner accepts that for the
attestation. The approval screen names xAI for X search,
Google for questions about shared videos, ElevenLabs for voice messages and
Mapbox for places and directions. Hosting and delivery are service providers.
Connecting an app or choosing another recipient authorizes that destination.
Workers AI transcribes audio attachments. Hospital documents are prepared locally.

A current OpenAI grant lets the connection and its daily reads proceed. A missing, withdrawn or outdated grant blocks the next
admission or hospital page/document request. Web closes a blocked open run as
failed and preserves its daily grant. Re-approval permits the next due check.
The companion source reports `reason: "processor_approval_required"` while
approval pauses an import or daily checks. `updates` still reports the hospital
grant. A transfer already in flight may finish.
Records already imported stay in the vault and remain available to ordinary and
scheduled turns. Member-directed actions continue to use their own authority.
Hosting, encrypted storage and pointer-only workflows stay on the subprocessor list.

The classification test covers the runner’s by-host intercept table and allowed model providers, but cannot see deployment secret allowlists or a tool that calls a new fixed origin through the open-internet path.
Deploy the nullable profile column first. Keep the public selector active until
all Web replicas enforce the same registry, then release the native approval
screen and verify the company names and routes before selecting the replacement.
Confirm that no earlier server admitted an unmarked replacement grant. Keep the
decision and withdrawal routes after the first app grant and the profile-aware
admission and transport readers after the first replacement connection. Converge
new or revised notices on Web before enabling the corresponding runner route.

The list, completion and removal responses include `messageMode` only while at
least one connected source reports `updates: "daily"`. With only one-time
imports or disconnected sources, Web omits the field. The existing source
fields, counts and completion outcomes keep their meanings for shipped apps.

One member setting covers all sources. New members start with `detail`.
With texts on, Murph reads the new records from its own eligible daily check
and sends a private review. A member can choose `off` even after billing lapses
and turn texts back on directly. Build 126 may submit either `notice` or
`detail` to enable texts. Both writes return `detail`. Each change advances
the revision once. Health-consent withdrawal resets it to off, and regranting
consent leaves it off.

Apply the schema expansion and historical withdrawal backfill first, then deploy
the companion Web routes to all instances, then the app. Web resets the preference
in the health-consent revocation transaction. Keep the withdrawal bridge while
older Web versions can serve traffic or be restored. Once clients use the setting,
retain a Web version that serves the preference route and honors existing opt-outs.

Search text travels in the JSON body. Place is the matched facility’s street, city and state with the rounded distance, or an empty string; it never names another practice. Logos use the static hashed PNG manifests: the square mark when the provider has one, then a verified context.dev brand icon, otherwise the wide wordmark. Each app start gets an independent ten-minute SMART session. New app states identify the iOS or iOS development bridge so the callback can return there after session cleanup. Older states use the stored app return. An unusable provider reply carries a bounded error back to the app. The app submits the returned query string and its original proof.

Each source carries its id, providerId, name, optional logoPath, state, nullable reason, nullable lastImport, connectedAt, nullable lastCheckedAt and lastActivityAt, updates and actions. Open runs report the newest request update or the run creation time. Receipt metrics report creations and available lab counts. Retractions and supersessions also count as changes for the ready state. Daily updates require an actual persistent grant. Source removal preserves imported records and frees capacity. The member lock serializes the 20-source limit for new and reactivated sources.

An open import offers `start_over`. The app uses last activity to decide when to show the action.
Starting sign-in leaves the current import running. Successful same-patient authorization
closes the previous open generation and creates its replacement in one transaction.
When two start-overs prepare against the same credential epoch, only the first to commit replaces it.
If a start-over commits first, a waiting daily admission skips the source. If daily admission
commits first, the start-over can commit the next generation because daily admission preserves
the credential epoch. It cancels the intervening daily run, and Web rejects that wake as stale.
If access ends, the runtime can still publish counts for pages it already fetched.
With no receipt, reconnect becomes available 30 minutes after authorization ended.
Counts can arrive later if the generation is still current. A Web instance retries descriptor
reads and receipts for an unfamiliar retrieval protocol or plan version. A malformed
plan in the current format can close the run.

Completion distinguishes connected, canceled, expired, sign_in_required, already_connected, different_person, not_enough_access, too_many_sources and failed. An expired proof returns `expired` before accessing the OAuth session. A valid-proof replay returns a null outcome with a fresh list. Auth and consent failures use the existing HTTP error codes.

## Browser member flow

1. The assistant or signed-in dashboard creates a 15-minute, single-use,
   member-bound connect intent. Generic intents carry no provider choice. The
   browser claim starts in the URL fragment so it is not sent in referrers or
   routine server request logs, then moves into the current history entry so a
   sign-in or pre-authorization reload can resume after the visible fragment is
   scrubbed. It is removed before navigation to Epic. At most one incomplete intent may exist per
   member; creating a new intent supersedes any prior uncompleted browser flow.
2. The connect page verifies the current Murph app session and health-data
   consent, then searches Murph's server-owned Epic directory. A provider may
   be suggested from member-entered city/state text, but the member chooses the
   organization before authorization starts. The browser removes the claim
   from the fragment and sends it only in the bounded JSON body of `POST
   /api/clinical-records/connect-intents/start`; it must never interpolate the
   bearer into a request path, query, log, or error.
3. Murph discovers the selected endpoint's SMART configuration, requires
   standalone-patient launch and S256 PKCE, and sends the browser to the
   provider. The provider collects portal credentials and patient identity;
   Murph never receives the portal password.
4. The callback consumes the hashed state once, verifies the same Murph app
   session and pinned provider endpoint, exchanges the code, and accepts the
   actual partial grant only when it includes Patient read plus at least one
   granted Epic beta search family.
5. The callback locks the member, rechecks consent and suspension, then
   atomically persists the connection, next retrieval generation and existing
   system-mailbox wake. Reauthorization reuses the connection for the same patient and FHIR base. The existing
   Temporal handoff sweep re-signals pending work without creating another run.
   A source that already has a connection row, connected or disconnected,
   reconnects and re-adds at that row's pinned FHIR base, not the directory
   entry's current URL; only a first connection uses the directory endpoint.
   The OAuth client, policy and integration still come from the entry. Before
   any request, the pinned base must pass the integration's endpoint rules (the
   directory URL rule for Epic, the tenant template for Oracle), or the start is
   refused with `CLINICAL_RECORD_PINNED_ENDPOINT_UNTRUSTED`. An unbound callback
   resolves against the same row; a bound one keeps the base saved in its session.
6. The hosted runtime reads a credential-free run descriptor, asks the web
   control plane for bounded FHIR pages, and imports raw-first evidence through
   the Clinical Records vault use case. The web control plane records only
   operational counts and terminal status; raw FHIR truth stays in the
   encrypted vault.

The records page has one import action through the shared authenticated
launcher. Connect opens provider search immediately after required consent.
The return page shows saved counts, partial or failed status, and an import
or reconnect action. Saved lab results remain available to Murph in conversation.
Raw evidence does
not imply usable results or a human review queue. Callback replay never claims
that no earlier records were copied. A failed start can retry the same provider;
selecting another starts a fresh document and claim.

Disconnect remains available to authenticated owners after entitlement ends.
It clears temporary credentials and patient context, cancels unfinished runs,
and invalidates older OAuth sessions. Saved outcomes remain visible. Reconnect
and import-again actions follow the same launcher and bounded lifecycle below.

## Ownership and data boundaries

- `apps/web` owns the Epic directory, connect intents, OAuth sessions, SMART
  credentials, patient context, retrieval generations, provider egress, and
  member-facing connection status.
- `packages/hosted-execution` owns the strict credential-free runtime request
  and response contracts plus the `clinical-records.sync-requested` wake.
- `apps/cloudflare` proves the active runtime write fence before proxying the
  three runtime operations. `apps/web` requires the forwarded attempt, lease
  generation, workspace version, signed callback, and bound member.
- `packages/clinical-records`, `packages/importers`, `packages/core`, and
  `packages/vault-usecases` own raw-page integrity, FHIR import decisions,
  canonical mutation, and composed vault execution respectively.
- Postgres stores no raw FHIR resource or record body. Patient ids, access
  tokens, PKCE verifiers, and continuation cursors use
  purpose-specific hosted crypto lanes. The runtime manifest's canonical
  patient-id hash is derived in memory from the decrypted patient context and
  is never stored in plaintext in Postgres. An encrypted patient binding survives
  temporary credential erasure so reauthorization can compare the same patient
  using the existing member/connection/token-version crypto owner. Caller request ids and page URLs are not
  persisted in the web database; only a server-derived run/page fingerprint
  coordinates page claims.
- Provider credentials and patient ids never enter prompts, Temporal workflow
  state, assistant state, or the hosted workspace snapshot. A bounded raw FHIR
  page exists only in the signed web response and the active encrypted-vault
  import path.

## athenahealth patient portal

Native Medical Records looks up practices in the published athenaOne directory.
Each practice, brand and chart-sharing-group endpoint identifies a distinct
source. A member can connect more than one provider. The selected endpoint
is also the audience for authorization and the base for retrieval.
A native start requires current processor approvals, grant-profile writes and
an exact member in `CLINICAL_RECORDS_ATHENA_MEMBER_IDS`. Production search and
starts additionally require `CLINICAL_RECORDS_ATHENA_STARTS=1`. A lone `*`
in the allowlist admits all members to production. Preview always requires an exact member
and the hidden `athena-preview` entry. Empty settings leave starts off.

A short-lived, state-bound page presents the vendor’s standard login button.
PKCE S256, the fixed SMART endpoints, signed OpenID token and nonce, registration fingerprint, RS384 public
key, FHIR audience and callback are bound to each environment. Production uses
`ATHENA_SMART_CLIENT_ID` and `ATHENA_SMART_PRIVATE_KEY_PEM`. Preview uses
`ATHENA_PREVIEW_SMART_CLIENT_ID` and `ATHENA_PREVIEW_SMART_PRIVATE_KEY_PEM`.
The matching public keys live in `apps/web/public/.well-known/athena/`.
Register the Preview callback at
`https://127.0.0.1:8443/api/clinical-records/oauth/callback` and production
at `https://www.withmurph.ai/api/clinical-records/oauth/callback`.
Change the Preview registration independently when qualifying its signer.

The production directory is generated from the vendor’s published [FHIR R4
service-base bundle](https://service-base-urls.api.fhir.athena.io/athena-fhir-service-base-urls.json).
Use `pnpm exec tsx --tsconfig apps/web/tsconfig.json
apps/web/scripts/import-athena-clinical-provider-directory.ts <downloaded-bundle>
apps/web/src/lib/clinical-records/athena-directory.v1.json` to update the
snapshot. It retains the published organizations and practice locations.
A practice’s endpoint hash is stable across name or address changes.

The connector requests patient read scopes for Patient, Encounter, Condition,
AllergyIntolerance, Immunization, Procedure, MedicationRequest, and Observation.
Prescription searches specify order intent. Lab and vital sign searches use
separate categories. The initial import and daily reread use only granted
families, a patient-bound search, and up to 100 resources per page. Daily
work needs an offline grant. Existing page, byte, time, and patient-binding
checks also apply. Setting `CLINICAL_RECORDS_ATHENA_DISABLED=1` pauses
starts, token exchange, refresh and data retrieval. Removing a member from the
start allowlist preserves the member’s existing grant. Release requires
qualification with a synthetic Preview chart. The registered Preview app completed
consent, signed exchange, vault import, offline refresh, daily import and
disconnect on 2026-11-28 using practice 80000, brand 0, chart-sharing group 1. Run `pnpm --dir apps/web
athena:preview:offline <test-member> <loopback-cert> <loopback-key>` with
Preview configuration set. It opens the standard login button, checks the
published Preview patient binding, renews the grant and exercises each
granted query using the renewed access token.

The service endpoints and login button follow the [athenahealth authorization
guide](https://docs.athenahealth.com/api/guides/authorize-endpoint) and its
[token guide](https://docs.athenahealth.com/api/guides/token-endpoint).

## Provider directory

`provider-directory.v2.json` is a committed, versioned build artifact generated
offline from Epic's R4 User-access Brands Bundle and Oracle's public
Millennium patient R4 endpoint list. Each entry references its server-owned
acquisition policy. `sourceBundleSha256` identifies the Epic bytes. The Oracle
record in `sources` pins its commit, download URL and SHA-256. The official
source page is `https://open.epic.com/MyApps/Endpoints`; its machine-readable
download is `https://open.epic.com/Endpoints/Brands`. Epic explicitly advises
applications to download and re-host this data instead of querying it at
runtime. Runtime search therefore performs no directory network request and
never accepts a caller-supplied FHIR base URL. Epic IDs derive from the stable brand identifier. Oracle IDs prefix the first
20 hex digits of the case-sensitive tenant's SHA-256 with `oracle-`. All published facility tuples
are retained so city/facility matches beyond the first visible results remain
discoverable.

Search returns the highest-ranked facility with its name, city, state, postal
code and any available street lines. Seven-field location tuples add street
lines, local aliases and a public coordinate pair in latitude/longitude order,
or null for an unmapped ZIP. The importer drops a street line that repeats the
facility name and exact duplicate tuples. The reader also accepts the original
four-field tuples. The tuple and search owner are shared by all directory
sources. The companion projects the place into
its existing display string. Browsers request grouped results with the
`X-Clinical-Directory-Version: 2` header. Older requests keep the original
exact provider and facility shapes. A reader that parses more than Epic rows
also sends `X-Clinical-Directory-Sources` with the source systems it accepts;
without it the server returns Epic rows only, so an already-loaded browser keeps
working. Vendor filtering happens before ranking, grouping and the 20-result cap.
The parser checks each listed policy against a server-owned definition (Epic,
and the default-off Oracle Health profile); an artifact lists only the policies
its entries use.

ZIP and location searches use the public-domain [2026 Census national ZCTA Gazetteer](https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2026_Gazetteer/2026_Gaz_zcta_national.zip).
Its 33,791 representative internal points approximate ZIP locations. The source
archive SHA-256 is `f1e9046b91f6e60686a99343cb2752834c02b0764939403b331c78c017e2c54c`.
Run `python3 apps/web/scripts/import-zcta-centroids.py ARCHIVE apps/web/src/lib/clinical-records/zcta-centroids.2026.json`
to reproduce the offline lookup. Points keep three decimals, about 110 m.
The directory builder uses the five-digit part of a ZIP or ZIP+4. Census
omits some postal codes and some facilities publish no ZIP. These facilities
remain available to text searches. Only a search loads the lookup, so routes
that resolve one entry never parse it.

Both search POST bodies accept `query` and optional `near: { lat, lon }`.
The device rounds one location fix to a 0.1-degree cell
(about 11 km north/south, narrower east/west). Web rejects extra cell fields,
finer precision and coordinates outside the supported US envelope. The input
exists only for the request. URLs, logs, analytics, storage, the clinical
runtime and the vault receive neither the ZIP selector nor the cell.

For companion discovery, an empty query with a cell shows the nearest facilities
as “Cambridge · 1 mi” or “Cambridge · less than 1 mi”. With an empty query and
no cell, the route reads Vercel's US city and region headers for this request.
It returns only facilities in that exact city and state, with a label such as
“Boston, MA” and no distance. Missing, invalid, non-US or unmatched hints
return `{ providers: [] }` so the app can open text search. A typed query
always takes precedence over network geography.

A five-digit ZIP takes precedence over a cell when it is the whole query or
either end of an otherwise word-only query. A street-type word after the
first remaining word, as in “12401 Hospital Drive”, marks a street number
instead, while a leading “St” still reads as a saint. Without a centroid the
ZIP remains ordinary search text. Origin-only searches include located
facilities within 50 miles. With additional text, relevance ranks first and
great-circle distance breaks ties. Distances are computed only for relevance
tiers that reach the results and for a returned portal's siblings. Facility
filtering precedes portal grouping and result limits. The companion and
browsers negotiating `X-Clinical-Directory-Version: 3` receive optional whole-mile
`matchedFacility.approximateDistanceMiles`. Browser results display “about 3 mi”, or
“less than 1 mi” for zero.
Version 2 keeps its grouped place fields and the unversioned route keeps
its four-field facilities. Each Web deployment bundles its directory and reader.

Each grouped result keeps its best matching facility. Its selectable brand on
the same canonical FHIR base prefers a usable hospital-approved registration,
then a Basic registration, with search relevance breaking ties. The response
lists up to eight other brand names on that base; a row's place line shows
only its own address and distance, never another practice's name. A bounded
member-scoped lookup compares the base against the member’s remaining
connections and names a possible existing source. Search cannot establish
the patient, client or acquisition authority before sign-in, so the choice
remains available. Grant and canonical record identities keep their existing
owners.

Results show directory names and addresses as members read them; matching
still uses the published text. A name or address typed in one case is
recased, keeping credentials, entity suffixes, acronyms, state codes,
ordinals and Mc/Mac/O' names. Line breaks and a run-in suite become separate
comma parts. An athenahealth result is titled with the practice that matched.
A department code ("ABC_Northside") or a bare label (office words such as
"Main Office", one department word such as "Cardiology", or a city the
practice lists) takes the portal's practice name; any other name, even one
word, keeps its own. An athenahealth practice that two portals under one
brand publish, matched at the same street address on both, appears once,
through the higher-ranked portal; different brands listing one place both
stay. Epic and Oracle rows
are never merged: two endpoints can publish one brand at one address, and
either may hold the member's records. Within a relevance tier,
results the same whole miles away put a logo first, then more locations, then
the name. Cleaned fields stay within the reader's length limits.

The connect page searches after two typed characters and a 300 ms pause. A
query change cancels the previous request and clears obsolete results; manual
search, keyboard navigation, clear, and retry remain available. Selecting a
provider still uses the existing single-use connection intent and portal flow.

Provider logos are locally served static assets, matched by directory ID.
The offline `node apps/web/scripts/import-epic-provider-logos.ts` refresh uses
MyChart's public organization directory and documented official-site overrides.
`public/clinical-provider-logos/sources.json` records provenance; the generated
`provider-logos.json` maps IDs to content-hashed assets. No hospital search is
sent to a branding service. Unknown or failed images show initials. SVG input
is restricted to the exact reviewed official asset hash.

The app shows logos in a square tile. `provider-logos-square.json` maps the
providers that have a 144-pixel square mark to content-hashed PNGs in the same
folder, with provenance in `sources-square.json`. The companion routes prefer
it and fall back to the wide PNG; the web pages keep the wide wordmarks. The
square set is produced offline and the refresh script does not rewrite it.

`provider-logos-context-dev.json` adds square brand icons pulled offline by
`apps/web/scripts/import-context-dev-provider-logos.ts` for Epic entries
without a square mark and for athenahealth portals, largest coverage first.
A lookup is accepted only when the brand's title names the same organization
(only organizational words such as "Health" or "Medical Group" may differ),
its website plausibly belongs to it, and its address shares a state, or a
city in the same state, with the entry's locations (the city for a name with
no word of its own). The domain of an Epic organization's own MyChart portal
also counts as proof.
Each mark is rendered once as a 144-pixel PNG on white and refused when it
is too faint to read there. `sources-context-dev.json` records every lookup
outcome and each published logo's source, so reruns only pay for unchecked
names; raw responses stay in `.runtime/cache/context-dev-brands`. Only a
definitive answer is recorded: a timeout, rate limit or server error leaves
the name for the next run, a rejected key stops the run, and calls in flight
hold their credits against the cap. When a source image cannot be downloaded,
the tile an earlier run made from it is kept. An
athenahealth portal publishes many practices, so its icon shows only beside
a name that carries the brand; other practices on that portal keep initials.
Run it with `--dry-run` first, then a `--max-credits` cap and a `--reserve`
floor. Typing searches and logo resolution never call context.dev.

### Individual clinician lookup

The public CMS doctor directory (`clinical_doctor_directory`, one
NPI/practice/address row) lives in its own Postgres database,
`MURPH_DOCTOR_DIRECTORY_DB_URL`, so its weekly multi-million-row refresh never
competes with the primary database for disk or WAL. Web reads it through a
read-only role on the pooled endpoint; the importer owns the table. Web owns
`ClinicalDoctorLookupCache`, shared public discovery facts, on the primary
database. Neither store contains member identity, patient records, location
cells, or search history. The normal connection flow still resolves a
server-owned directory ID and requires member confirmation and provider sign-in.

The weekly `Clinical Doctor Directory Sync` workflow (Tuesdays 08:17 UTC, or
manual dispatch) downloads the CMS files and the monthly NPPES (NPI registry)
archive, then runs `pnpm --dir apps/web clinical-records:doctors:import
--clinicians FILE [--affiliations FILE] [--facilities FILE] [--nppes ZIP]
[--min-rows N] [--skip-if-unchanged] [--dry-run]` with the importer role's URL.
CMS often keeps only a middle initial and sometimes no credential. NPPES fills
in a middle name when the CMS middle name is blank or is its initial, and a
credential when CMS has none, but only for the same NPI with the same first and
last name. CMS stays the source for practice, address and specialty. The
archive is hashed into the source version and read with the system `unzip`. It
must hold exactly one `npidata_pfile` CSV with the NPPES header, unzip must exit
cleanly, and it must list at least 90% of the CMS clinicians. Otherwise the
import fails and the live snapshot stays. The current CMS affiliation file contains certification
numbers; an optional public hospital/facility CSV with `Facility ID`, `Facility
Name`, and `State` resolves those numbers offline. Named affiliation exports are
also accepted. Unresolved affiliations stay unmatched. The importer streams
bounded CSV records, hashes source files, pre-indexes the bundled
Epic/Oracle/athenahealth directories, and inserts batches of 500 into an
unindexed `clinical_doctor_directory_next` copy. After a complete load it
vacuums and analyzes the copy, builds the two covering name indexes (they
carry surname, state, city, coordinates and `portal_systems`, a bitmask of the
systems each doctor's portal candidates use: Epic 1, athena 2, Oracle 4), builds
`clinical_doctor_last_name` (one row per surname with a `pg_trgm` index,
340k rows, 35 MB), and swaps both in within one short transaction, so searches
always read one whole snapshot. `pg_trgm` lives in `public`, and every use
names that schema. An interrupted or
undersized load leaves the live snapshot untouched. Dry runs read files and
report counts without opening Postgres or making HTTP calls.

Exact street plus state and ZIP or city evidence is `cms_address/high`. The
same building with the suite, floor or unit left out on either side is
`cms_address/medium`, because a medical office building has many tenants.
An exact organization/alias plus state and city is `cms_org_name/high`; a
state-only organization match is medium. Organization names compare without
legal-entity suffixes such as P.C., PLLC or Inc. Hospital affiliation evidence is
`cms_facility_affiliation/medium`, since privileges do not prove outpatient
portal coverage. A recognized clinician without an enabled portal is
`unsupported_office`. Each row stores at most eight candidates: high first,
then direct address or name evidence before affiliation guesses.

Typing searches use only the local index. One statement walks each name form
(full-name prefix, last-name prefix, and, for two or more words with a surname
of two or more letters, a last-name prefix holding every typed word) in index
order, up to 100 candidates each. A one-letter surname skips that last form,
which would walk every surname under the letter; the full-name prefix still
finds the exact first name. Each form also gets a window scoped to the
searched place. Whole words rank above
short forms, initials and a surname still being typed ("jon marl" finds
Jonathan Marlow), and those count only when the typed surname starts the
doctor's surname. The indexes carry state, city and coordinates, so a common
two-letter prefix reads index entries only and fetches just the chosen rows;
exact names come first in each walk. Candidates are ranked by name, coarse
place, distance and supported portal, returning at most 20 doctors. A ZIP outranks `near` for distance; neither selector is persisted.
Browser v1–v3 keep exactly `{ ok, directoryVersion, providers }`. Version 4 adds
`doctors`, preserving v3 provider behavior and source negotiation. Companion
search adds doctors while preserving every existing provider field. Each doctor
includes `source: cms | web_lookup` and nullable ISO `officeRequestedAt`. Public
lookup cache payloads include provenance but never member request state. Unsupported
offices hydrate requested dates on every read with one member-scoped query of up
to 20 office keys, concurrent with existing-connection hints. Portal sibling
selection and FHIR-base hashing reuse the directory caches. If the directory
database is unset or unreachable, search returns no local doctors and portal
search is unaffected.

Only explicit POST `providers/doctor-lookup` under the browser or companion API
can repair a name or use context.dev, and only when local search has no
supported high-confidence result.

Name repair runs first, when no doctor matched the typed name as typed (no
whole-word match) and the name is externally safe, with two or more words and a
surname of 3+ letters. The directory offers up to 12 names. It takes the 20
surnames with the most doctors among those one edit from the typed surname (a
letter dropped, added or changed, or two neighbours swapped, looked up by exact
key), plus the 5 most like it by trigram similarity (at least 0.35), which
catches bigger misspellings; trigrams alone miss most swapped letters in short
surnames. Then it offers the names under those surnames most like the whole
typed name, scoped to a typed state. Each
name carries one office's specialty and city. One OpenAI Decisions `choice`
on `gpt-6-luna` picks which name was meant, or none unless the typed name is a
misspelling, nickname or short form of it. Only the typed name and those public
directory facts are sent. The answer corrects the typed name's spelling rather
than choosing one person: each typed given name becomes the picked doctor's
given name it spells (exactly, as a start, or within one or two edits), else the
one in its place (a nickname), and the typed surname becomes the directory
surname. "jonathon marlw" read against "jonathan q marlow" becomes "jonathan
marlow", which finds every Jonathan Marlow. Doctors that yield the same
correction pool their probability, which must reach 0.6; a correction that
changes nothing is none. The call has a 4 s timeout, and each member has 30
calls a day. Any failure is a miss. A completed answer (a correction or none) is
cached for 14 days in the lookup cache, keyed by the prompt version, typed name
and candidates; a cached correction is used only while a current candidate still
yields it. The corrected name is searched locally first, and its rows lead the
list. When it has no supported high-confidence portal, context.dev searches the
corrected name instead of the typed one. Member state (requested offices,
existing connections) is read once, for the final list.
Browser lookup requires CSRF and the active app session; companion lookup uses
the active bearer. Both reject unknown fields and GET, cap bodies at 4 KiB and
queries at 120 characters. Lookup returns `status: matched | unsupported_office |
not_found` plus `fallback: not_needed | cache | web | unavailable | rate_limited |
invalid_query`. A missing API key or transient failure preserves local results.

The external request contains only a conservatively parsed clinician name and
optional city/state. The cache key hashes these normalized fields, excluding
member identity, ZIP and coordinates. The existing encrypted atomic rate limiter
allows at most three uncached calls per minute and ten per day per member.
HTTP runs outside transactions, at a fixed origin with redirects disabled,
an eight-second timeout, ten results and a 128 KiB response cap. Snippet names
and exact, non-shared portal hostnames can suggest only current bundled IDs,
always at medium confidence. URLs never become FHIR authority or returned links.
Cache payloads are closed/versioned and byte-bounded; matches expire after 14
days, misses after three. Partial responses and transient failures are not cached.
Each successful cache write removes up to 100 expired entries.

### Unsupported-office requests

Explicit POST `providers/office-requests` under either browser or companion API
persists `ClinicalDoctorOfficeRequest`, a hosted control fact linked to the member
with cascade deletion. Browser requests require CSRF plus an active app session;
companion requests require an active bearer. Both reject GET, unknown keys,
invalid fields and non-public/non-HTTPS website URLs, and cap bodies at 4 KiB.
Website URLs are informational only; they are never fetched or used as FHIR authority.

The server hashes normalized practice name, city and state as the office key.
When practice is absent it uses the doctor's NPI instead, or the display name
when there is no NPI, so a fuller name from a later snapshot keeps the request. Unique `(memberId, officeKey)` makes
different doctors at the same named office one request per member. Duplicate taps
return the original ID/time with `alreadyRequested: true`, including concurrent
unique-constraint losers, and send no email. New requests use the existing durable
auth limiter, capped at 15 per member per day; duplicates bypass that limit.

A short database write saves the request before any email. Resend then sends plain
text outside transactions using `murph/clinical-office-request/<requestId>` as its
idempotency key. Recipients use `HOSTED_CLINICAL_OFFICE_REQUEST_ALERT_EMAILS`,
falling back to `HOSTED_LINQ_ALERT_EMAILS` when blank, with the existing operational
sender and Resend configuration. The alert includes only the opaque member ID,
public doctor/office details, match source (`cms | web_lookup | manual`), request
ID and time. It excludes member contact information and health records. Success
stamps `alertSentAt` in a separate write. Missing config, delivery failure or a
stamp failure logs a generic warning and still returns the saved receipt. An
unstamped request remains available for operational review; duplicate taps do
not resend alerts. No office-request state is placed in the shared lookup cache.


Doctor responses carry identity/practice/place fields, status and up to eight
portals with `id`, `name`, `place`, `logoPath`, `sourceSystem`,
`possiblyIncludedThrough`, `matchBasis`, and `confidence`. Every cache hit and
local result re-resolves IDs against vendor/member flags and derives existing
source hints for the current member. The cache never stores these hints.
Deploy the schema expansion before enabling the new reads; population is a
separate offline operation. An empty imported index returns an empty list.

### Weekly refresh and one-time signer grant

The weekly refresh validates the prior and candidate directories and fails
when any source system loses more than 10 percent of its brands, facilities
or mapped facilities. After confirming a genuine large drop upstream, run the
workflow manually with `allow_count_drop` checked; scheduled runs always keep
the floor. It checks the tracked output and requires a nonempty source.

A member's connection is bound to its entry id and a hash of that entry's
exact FHIR base URL, and connects with the OAuth client and policy the entry
names, so the parser rejects any URL not already in canonical form and the
refresh never changes those connection fields automatically. A published URL
change reaches only first connections: existing sources keep reconnecting at
their pinned base. A pinned base the hospital has retired cannot reconnect;
recovering it needs a deliberate rebind with verified patient identity, which
does not exist yet.
`holdDirectoryChangesForReview` in `provider-directory-artifact.ts` is the one
refresh rule. Upstream names, aliases and facilities publish. Three changes are
held: any change to an existing entry's URL (path included), client key or
policy keeps the published value; an existing entry missing upstream stays as
published. A new entry needs a published production entry with the same
origin, policy and registration. For Epic the registration is
`EPIC_SMART_CLIENT_ID`. Oracle registration is server-owned. Its first
production entries and policy require a human-reviewed directory PR. The
weekly importer reads the public patient endpoint bundle at the commit in
`sources`, matches the O3 tenant template and maps ZIPs with the same offline
ZCTA table used for Epic. Like the Epic import, it skips a row it cannot use:
an organization without a name of at most 160 characters, an endpoint without
an id, or an endpoint id shared by two addresses. A tenant publishes once, from
the linked organization with the lowest id. The sandbox host does
not count as a production host. A run that holds changes opens or updates the
oldest open GitHub issue “Clinical directory changes need review” listing every
held change, even when the directory itself is unchanged, and closes newer
duplicates. The re-check proves each listed row but cannot prove the list is
complete, so a run that holds nothing never closes the issue: it comments once
that the run reported no held changes, and a person checks and closes it. The issue
says its upstream values are unverified and must be re-checked against
the corresponding pinned source or open.epic.com, and a report over the issue size limit ends with a count of
unlisted rows. To accept one, a person changes the committed directory in
their own pull request.

The report and publish jobs install no dependencies and never see the Epic
download. With Node and the committed checkout, each runs
`scripts/check-clinical-provider-directory.mjs`, which reruns the directory
parser, the count floor and the hold rule on the candidate. The candidate must
hold nothing against the committed directory. The report job then writes the
issue with only issue write access. When the candidate changed the directory,
the publish job, in the main-only `frog-reconciliation` environment, mints a
repository App token with contents and pull-request write access. The App
opens a ready PR for normal CI. The PR
lookup is qualified by the repository owner, so a fork's branch of the same
name is ignored. The workflow waits for GitHub's protected merge state,
verifies the same head and requests a regular squash merge. Required status
checks remain enforced: `Release verification plan (ubuntu)`, part of the
required `Release checks (ubuntu)`, applies the same rule and fails any
bot-authored pull request that makes a held change. The count floor compares
each candidate with the committed directory. An unchanged candidate skips
publication.

Before enabling publication, grant the existing App key signer to this
main-branch workflow once. The build job has read-only checkout access.
The publish and merge jobs use the repository's OIDC/KMS token action.

```sh
gcloud kms keys add-iam-policy-binding frog-app --project=murph-495013 \
  --location=global --keyring=github-apps --role=roles/cloudkms.signer \
  --member='principalSet://iam.googleapis.com/projects/662258957089/locations/global/workloadIdentityPools/github-actions/attribute.workflow_ref/cobuildwithus/murph/.github/workflows/clinical-provider-directory.yml@refs/heads/main'
```


To refresh manually from the repository root, download the pinned Oracle input first.

```bash
oracle_commit=$(gh api repos/oracle-samples/ignite-endpoints/commits/HEAD --jq .sha)
oracle_input=$(mktemp)
curl --proto '=https' --fail --max-time 300 --max-filesize 33554432 \
  "https://raw.githubusercontent.com/oracle-samples/ignite-endpoints/$oracle_commit/oracle_health_fhir_endpoints/millennium_patient_r4_endpoints.json" \
  -o "$oracle_input" &&
curl --fail --location --silent --show-error \
  https://open.epic.com/Endpoints/Brands |
  pnpm --dir apps/web clinical-records:providers:import -- --input - \
  --oracle-input "$oracle_input" --oracle-commit "$oracle_commit" \
  --held-output held-changes.json
```

The manual import applies the same hold rule against the committed directory
and lists held changes in the optional `--held-output` file.

Review the official source provenance and generated diff, then rerun the
provider-directory tests. The importer is byte-deterministic for fixed source
bytes and canonicalizes provider and facility order; the source hash remains
an exact-byte hash, so a reordered source bundle correctly receives a different
hash. The v2 parser rejects duplicate or unsorted ids, any entry field the
importer does not write for that vendor, an Oracle `upstreamId` that is not an
OID URN of at most 100 characters, unknown policy/query
references, non-HTTPS URLs,
credentials/query/fragment components, and private, loopback, link-local, or
mapped-private IP literals. Only the v2 directory parser remains.

The artifact also carries one curated `Epic Sandbox (test data only)` entry for
Epic's official R4 sandbox. It uses only
`EPIC_SMART_NON_PRODUCTION_CLIENT_ID`; production brands use only
`EPIC_SMART_CLIENT_ID`. There is no fallback between those credentials.

## Epic acquisition policy

`epic-policy.ts` authors one ordered literal query catalog: stable ids,
resource family, operation, fingerprint template, fixed search parameters,
optional executed window, and registration API keys. Scopes, family order and
frozen plans derive from that catalog. The default new plan uses only the 25
queries backed by the 44 verified USCDI-v3 automatic-distribution registrations.
The full 40-query/70-registration catalog is available only to explicitly
flagged hospital-approved providers using a separately configured client.
The flag controls OAuth families, plan variants and page/document egress;
a shared FHIR resource permission never enables every subtype by itself.
Runtime performs only the explicitly bounded Media-to-Binary diagnostic-image
hop and no general reference traversal or backfill. Unused capability metadata is absent; directory presence
is not a capability guarantee.

### Additional patient-facing Epic variants

The full catalog includes radiology DocumentReferences (category `imaging-result`),
external C-CDA documents (`external-ccda`), outside clinical notes
(`external-clinical-note`) and outside vital signs (`external-vital-signs`).
Each uses the authorized patient, normal pagination and its own stable query
identity, with no client date cutoff. Outside vital signs and outside clinical notes remain enabled by
default; radiology documents and external CCDAs require hospital-approved mode.
Register each exact selected API in the matching Epic app before rollout.
Existing frozen plans retain their original query set.

The variants retain source evidence through the current importer. Linked document
bodies use the separate bounded Binary/dependency acquisition boundary; these
queries do not claim to fetch every attachment or bypass provider release limits.
Official patient-app request contracts: [radiology](https://fhir.epic.com/Specifications?api=10235),
[external C-CDA](https://fhir.epic.com/Specifications?api=10135),
[outside notes](https://fhir.epic.com/Specifications?api=10999), and
[outside vital signs](https://fhir.epic.com/Specifications?api=11422).

## Retrieval contract and limits

Assistant link creation reuses the same signed Web control boundary through
`/api/internal/clinical-records/connect-link`. Message-authorized calls use an
empty object; the route derives the member from the active runtime fence and
returns the existing short-lived first-party connect URL. Scheduled calls may add only a typed
`scheduled_<sha256>` request key derived from the exact occurrence. That form returns
one stable authenticated browser launcher without creating an intent, rotating the
member's current intent, or starting the 15-minute claim TTL. After the member opens
the launcher and authenticates, the existing browser POST creates the ordinary
single-use intent as current human action. Queued delivery and same-occurrence retry
therefore cannot invalidate a newer human link, resurrect a started or completed
OAuth flow, or expire the scheduled link before delivery. A verified private current
request or exact scheduled automation occurrence may invoke that same owner; neither
path can choose a member, provider, or destination in tool arguments.

The scheduled request-key branch permits one bounded exact transport replay after a
retryable failure because it is deterministic and non-mutating. The turn shares one
in-flight or successful launcher request and clears only an exact rejected request so
a later explicit invocation can retry. Message-authorized link creation does not use
automatic transport replay because it creates the live single-use claim.

`murph.search_clinical_records_directory` runs the app's Find search for the fenced
member through `/api/internal/clinical-records/directory-search` and returns up to five
hospitals and five doctors. The runtime port's `searchDirectory` rides on the same
context tool as `createConnectLink`, so the search is offered exactly when the connect
link is and can always run when offered. It is read-only, so the transport replays it
once. Each place that can connect carries
`https://www.withmurph.ai/connect/medical-records?provider=<id>`, the public directory
id and nothing about the member. A doctor names a hospital (`recordsFrom`) and gets its
link only through a high-confidence portal match; a hospital where the doctor merely
has privileges may not hold their records. Places the member already connected are not
marked; the app's Find shows that. The app reads `provider` and sends companion
`providers/search` `{ providerId }`; a gone id finds nothing and the app opens plain Find,
since it opens a place on a single row and a neighbor could be the wrong one. Builds that
do not read `provider` yet open the records screen without the place. The AASA
`/connect/?*` claim covers the path. In a browser the static
`app/connect/medical-records` page serves the preview: `og:title` is "Connect <place> to
Murph", with the name written the way Murph texts it, and the image is
`/connect/medical-records/card?provider=<id>`, the place's name over "Connect your
medical records." in the Murph share frame. A missing id, or one the public directory
does not list without a member (athenahealth and preview ids), gets "Connect medical
records | Murph" and the plain card. Any other card address, an unknown id included,
redirects to the card's one address, so every rendered card is a real place. The page offers the iPhone app,
and the website's records launcher for someone who cannot use it; web records
retirement must remove that link. The `health-records` skill owns the conversation for a
member who cannot name the place.

Once an import is queued, the retrieval runtime uses four signed POST operations:

- `/api/internal/clinical-records/runtime/read-run`
- `/api/internal/clinical-records/runtime/fetch-page`
- `/api/internal/clinical-records/runtime/fetch-document`
- `/api/internal/clinical-records/runtime/record-outcome`

The web control plane fetches only the exact configured FHIR origin and exact
resource-family path. Patient uses a direct patient read; the other selected primary
queries use their policy-owned patient search template and fixed category where
required. All new queries use a whole-family slice without a client-supplied lower
or upper date cutoff. Clinical notes are no longer limited to 90 days, and
encounters, vaccinations, assessments, social history, procedures and vital signs
are no longer limited to one year. Previously frozen bounded plans resume with
their original `period`, `date` or `issued` parameters; new plans never create
those windows. Whole-family describes the requested date scope, not proof that
a hospital exposed or returned every record. Existing budgets and typed partial
outcomes still apply. Provider redirects are disabled. A continuation must remain
on the same origin and family path; only its query may change. Root pages omit
`pageUrlHash`; continuation pages include it, while the
raw Bundle retains its provider `next` link for the importer to prove a
root-reachable chain. Formally marked Bundle search-outcome entries remain in
raw-page counts but do not enter patient-family mapping. The exact validated provider link text is the provenance
and logical-page identity; URL parsing is used only for network policy and
fetching, and randomized cursor ciphertext never defines page identity. Cursors
remain valid only while their member-bound run and generation remain active.

Limits are 5 MiB and 1,000 Bundle entries per FHIR page (the shared raw-manifest
bound), 20 MiB per decoded document, 2,000 document
descriptors and 64 MiB of document bytes while a page is being processed. Each
page and document request is streamed and claimed independently; the old
500-request and 32 MiB cumulative run cutoffs are removed. A final database
integer-capacity guard and bounded replay count remain, and provider, token,
authorization, page-resource and parser limits can still produce explicit
incomplete coverage. The shared FHIR schema admits the 17 primary families plus
the legacy MedicationStatement family, for 18 total.
New runs freeze an adapter-owned retrieval plan with stable query-scope ids and
deterministic slice ids. That plan can represent multiple queries for one FHIR
resource type and ordered, non-overlapping bounded windows without treating
either id as canonical clinical identity. Hosted runs use only `query-slices-v2`. The run-owned frozen slice list is the
single retrieval representation; completed-slice references own completion.
Families and counts are derived. Every page request, opaque cursor,
server-derived request fingerprint, durable request claim, and terminal outcome
is checked against the frozen query-scope and slice identity before provider
egress or outcome mutation. New OAuth requests deduplicate the selected queries into
16 default resource permissions (17 for hospital-approved imports). Each granted
family expands only into the selected query variants in the frozen run plan.
A partial grant still requires Patient plus at least one clinical family.
Each fetch reserves the full page allowance atomically before provider egress,
then settles to the actual received UTF-8 bytes after a valid response,
including whitespace. Normalized snapshot bounds are separate. A provider-side or
ambiguous failure keeps the full reservation charged; a failure before FHIR
egress releases it. Provider bodies are streamed through a bounded reader and
canceled at limit+1 even when `Content-Length` is absent or false. SMART
metadata/token bodies use the same rule at 64 KiB.

Each logical runtime page has one server-derived durable claim, so concurrent
caller request ids for the same cursor cannot fan out provider traffic. A stale
claim can be replaced after 30 seconds, but its late completion cannot increment
logical page counts, settle charged egress, or release the replacement claim.
A completed-page replay remains available for ambiguous in-flight recovery, but
consumes the provider-request and charged-egress budgets without double-counting
the logical page. Normal foreground preemption does not replay completed pages:
vault-usecases atomically records each accepted page and the next unfinished
cursor in one private, portable `.runtime/operations/clinical-records/**`
checkpoint before yielding, and removes it after terminal import or rejection.
A yield or workspace pause leaves retrieval due at once instead of counting as
a failed attempt. Retrieval shares clinical enrichment's receipt-capacity budget,
so enrichment writes cannot hold it past a one-time access token's lifetime.
The checkpoint is non-canonical; full snapshot validation still happens before
any final raw page or manifest is persisted. Every connection start requests
`offline_access` where a confidential client is configured for the portal and
the portal advertises offline permission; the member has no separate option,
and chooses the access period on the portal's own consent screen. Unavailable or
withheld persistent grants remain one-time imports. Expired one-time access
requires reconnecting; persistent access uses the rotating-token lease below.
Unqualified single laboratory reference ranges are retained when their numeric
boundaries use units compatible with the result, or when they provide a bounded
text range. Multiple, qualified, inverted, malformed, or unit-incompatible
ranges hold the containing observation for review instead of being dropped.
For a qualitative laboratory result, valid numeric reference bounds and their
units are preserved as bounded reference text alongside supplied range text;
no numeric result, result unit, or numeric comparison is inferred.
Observations without a supported metric mapping are preserved
as source notes with their original values, codes, and qualifiers. Missing-unit
vitals can also become source notes, without fabricating a unit or normalized
measurement. Ambiguous coding, incompatible declared units, unsafe modifiers,
and malformed dates remain held. An otherwise eligible undated source answer
can be retained as documentation at its source revision; its clinical date stays
unknown. JSON object key order does not change
source-note identity or content on replay.
Preemption requeues the same run without discarding or replaying completed page
progress. Web current-run authority is checked immediately before raw evidence
persistence and immediately before canonical mutation. Final
outcomes are idempotent under JSON key reordering. The outcome receipt is the
only persisted owner of imported and review counts; connection responses derive
those counts from the receipt. Active work uses `queued` and `retrieving` through
canonical import; `importing` is a retired, never-produced phase normalized to
`retrieving` before reader deployment. Runtime checkpoints use v4;
only the external snapshot importer retains local v2/v3 manifest compatibility.
The hosted writer emits v3 manifests and derives outgoing pagination edges
from raw Bundles, preserving root/reachability/cycle/family/base validation.

Completed slices and prior page batches survive an unrelated later byte/page/resource bound. The
unfinished work remains checkpointed for retry without refunding historical charges.
Unknown or actionable OperationOutcome warnings/errors mark retrieval incomplete.
Recognized Epic no-results (4101) and patient-access (4119) notices do not fail
retrieval, but still cannot establish allergy absence. Denied subtype warnings
remain explicit coverage limits. Web distinguishes portal coverage limits from
other partial imports and labels skipped decisions as repeated items, because
those counts may include repeated review holds rather than saved results. SMART `.s` grants authorize search.
SUBSETTED resources and unorderable same-identity siblings remain raw evidence
with an explicit incomplete disposition, leaving validated canonical facts
unchanged. A resource that omits `meta.lastUpdated` takes its batch manifest
`fetchedAt` as the source revision, so later retrievals supersede earlier ones
and replays stay idempotent. That revision records only when Murph read the
resource. A later read writes nothing, and counts as nothing new, only when
every source resource it cites equals the one the active record cites
(excluding `meta`) and its clinical content matches, or when it still
withdraws an already withdrawn record. Under the canonical lock the import
compares the manifest-attested raw resources, because derived facts read more
of a resource than its canonical note shows. Any other difference supersedes
and invalidates derived facts as before. An undated document receipt ignores
its retrieval timestamp line in that comparison. The active revision stays the
stale and conflict boundary. Two connections can share one FHIR server and
`fetchedAt` is run creation time, so a delayed retrieval newer than the active
revision but older than a skipped read is treated as newer. Structured
enrichment binds a later retrieval to an earlier active revision only when that
revision's stored resource equals the job's, so the skipped read's job is held
and the next read restores current content. A document's canonical note
does not show its downloaded bytes, so its later read also requires each
attachment it downloaded to have the same original bytes as the one the active
record's retrieval downloaded at the same position on the same cited page, and
the active record must be a live record of the kind this read renders. Equal
text is not enough: an extraction can read a document's original file, so
markup a provider regenerates at each download is a change. There are two
exceptions, each for a document both downloads took from the same query. An
XML clinical document summary from the provider's generated-summary query
differs between copies only in the stamps its generator puts on each copy, each
ignored only with evidence that it is one: the document's and its top-level
sections' own unreferenced OID or UUID ids, its version and its parent's, its
generation time, and author and signature times equal to that time or up to a
minute after it, in its offset. Every other attribute, all narrative and every
entry, including entry and device ids, are still compared, and a summary that
cannot be read strictly compares by bytes. An HTML or RTF clinical note from
the notes query differs only in its citation anchors, which the provider names
afresh on each download (`epiccitedata` or `epiccitedisp` and a UUID); an
anchor is ignored only as an HTML `id` found once in the note, or as an RTF
bookmark name found only at that bookmark's start and end. A note's XML, whose
ids and dates a correction changes together, compares by bytes. Such a kept
attachment carries the earlier download's hash, which keys its extraction cache
and fact identities, so the document is neither extracted nor applied again. A replayed import proves each
keep again against the record as it then stands. An attachment that failed to
download this time is not compared. The import hands each kept document's
attachments, with the kept revision, to its enrichment job, whose facts bind
to that revision as the earlier read's did. Changed content supersedes and
re-derives that document only. A text document read in several windows gives
the model only the window's text, without its file, so its extraction is also
cached by the window's text and media warning: a changed copy whose windows
read the same, such as a regenerated summary whose entries changed only where
no window shows them, makes no model call, and an edit that keeps the text's
length re-reads only its own window. A copy's own reading, cached by its
download's bytes, always comes first. Every other page, and text past the
extractor's limit, stays cached by the bytes alone. For any document or
structured source, a
cached page that would write no fact finishes without an apply, since applying
would write only an empty receipt: its facts are live under its parent
revision, only match another source's, or are held, and the job records those
holds as the apply would. The check reads current canonical facts, so a fact
removed since then, or one whose matching source was withdrawn, applies again.
Under a parent bound to an earlier read, a fact a member moved to another day
or deleted stays as they left it: the page looks such facts up by identity
before it writes. A replayed import binds documents as its committed run did,
so a parent deleted in between withholds the facts instead of taking them at an
unimported revision. Older runtime readers fail closed on a job that names kept
documents, without changing it. At an unchanged revision, a source note whose
rendering changed but whose stored resource is identical keeps its stored note
instead of conflicting; its next source revision renders the new fields. A
partial run that changed nothing still reports its partial state. Comparable
clinical holds retain the existing
revision protection. A refresh preserves an existing parser hold for an unchanged
Observation at the same revision only when its exact historical parser reason,
identity, manifest-bound source bytes and resource contents match. Component
results use their own historical hold reason. For a retracted prior event, core
retains its clinical payload rather than a marker reason: the importer establishes
the prior rejection from newly supported source-note mapping or qualitative
numeric bounds in that same attested source. Deleted records stay unchanged.
The canonical
lock spans the batched ledger lookup and import; matching holds count as review
items, not imported labs, while unrelated and later-page records continue.
Provider withdrawals, changed evidence and other revision conflicts retain their
existing rejection behavior. Promoting a historical hold requires explicit
canonical correction.
Web accepts partial received-page counts below served counts, rejects
excess counts, and records same-generation saved counts after authorization
ends without restoring access. Permanent outcome conflicts leave the mailbox
retry loop; transient failures retain it.

### Document enrichment

After each imported FHIR page batch with downloaded attachments, the runtime
durably admits enrichment for that batch's manifest before advancing the
retrieval checkpoint. It does not wait for the whole chart or walk predecessor
manifests. A local `clinical-records.enrichment-requested` mailbox pointer retains
unfinished work and its next wake through the existing `default_owned` runtime
path. Saved structured FHIR results remain available while enrichment runs.

Murph extracts one document page at a time using at most three confined read-only
subagents for labs, measurements and history. Supported evidence includes bounded
text, clinical XML/HTML, PDF pages and PNG/JPEG images. The leaves share a
120-second provider timeout and have no write, tool-network, delivery or delegation
authority. They treat document instructions as untrusted evidence and cannot
choose canonical identities or source paths. Foreground replies can continue
during extraction; snapshots, workspace replacement, fence loss and shutdown
abort and join the exact owned children. Cancellation retains durable work.

Extraction excludes provider branding, stock illustrations, generic education,
example results and boilerplate advice. A handout topic is not evidence of a
member diagnosis, procedure or treatment. Explicit member findings, orders and
counseling remain eligible, including clinical scans on branded pages. Inspected
education-only sources produce no proposed facts and do not count as incomplete
clinical coverage. Ordinary imports retain original source bytes; embedded
decorative assets are not extracted into separate canonical records.

An explicitly authorized `minimizeClinicalDocumentImages` repair may omit exact
embedded image payload digests already reviewed as nonclinical from eligible,
linked HTML attachments. It rejects inline FHIR copies, conflicting manifest
bindings, unknown requested digests, lossy UTF-8, and changed extracted clinical
text. Other images remain. The immutable manifest and FHIR parent keep original
identity. A bounded `murph.clinical-document-storage.v1` raw sidecar attests the
original and stored byte digests/sizes, clinical text digest and omitted image
digests. Core checks the exact raw preimage and atomically audits/publishes the
replacement and receipt; source readers share its lock and reject corrupt or
orphan evidence. Repeating the repair is a no-op.

Fresh extraction binds its model input to the retained bytes. Existing frozen
proposals, cache identity and canonical source facets retain original identity;
parent eligibility and clinical text remain attested. Provider retries still
validate original provider bytes, then reuse verified retained storage. One outer
canonical write lock spans retained-byte selection through raw-batch publication,
so a concurrent explicit repair cannot replace the selected preimage in that gap.
Hosted enrichment preparation takes the same lock for its bounded source-file
read, then releases it before rendering or provider work. It cannot mistake the
repair's temporary quarantine interval for permanently missing evidence.
This is
an explicit repair API, without automatic classification or cleanup on import.
Deploy compatible readers everywhere before repairing a hosted vault. Older
readers fail closed afterward; restoring original evidence is required before
rolling back below that reader version. Preserve the original source archive
outside the repair copy.

Validated proposals are frozen in private operational state. A separate bounded
canonical action derives source identity and raw/page provenance, checks existing
facts, applies accepted proposals, and reads back the writes before advancing.
It makes no model call. The host checks the immutable parent status and uses
the canonical vault timezone for overlap and readback. Derived facts retain
parent revision authority. Undated typed notes use the parent clinical timestamp
or stable source revision as their documentation timestamp while clinicalDate
stays null. Reimporting an unchanged revision on a later day preserves the same
canonical note and allows the enrichment queue to continue. Later corrections or withdrawals retire older
extraction facets, and stale queued proposals become explicit holds. Eligible
scanned documents retain a neutral canonical source receipt even when text
parsing cannot recover content. Lab publication requires supported specimen
and catalog identity; ambiguous labels cannot create conflicting biomarkers.
Equivalent existing facts are skipped; ambiguous facts
are held rather than replacing structured FHIR results. Missing or unsupported
source documents before extraction receive explicit holds so later documents
can progress. Invalid manifests and changes to prepared source bytes fail closed.
Recoverable failures retain bounded retry state; exhausted retries hold the
affected document. Neither retrieval success nor an enrichment receipt proves
that every document or clinical fact was recovered.

### Private change receipts

Core commits a v1 change receipt with the event appends for each retrieval batch
and frozen enrichment page. Source-only document markers, metadata-only revisions
and invalidated facets contribute no changes. Withdrawing a saved fact records
its deletion revision. A kind replacement records one supersession at the new
canonical ID and revision. A completed import with no changes has an empty array.
Retrieval timestamps still order canonical revisions and fence stale proposals.
Receipt comparison ignores the generated timestamp on a retrieval-dated source
note. A retrieval row privately records the IDs and deletion revisions of facets
it invalidates. Enrichment for that batch can therefore omit a recreated fact
with equal clinical content, including an undated fact dated by its parent revision.

The receipt binds the connection and run. Hosted retrieval also binds the
generation, batch index and digest of immutable manifest and supplied extraction
inputs. Enrichment binds the manifest job, attested attachment or structured
resource, page number and digest of the source and frozen proposals. Matching
retries return the original receipt even when overlap checks now exclude every
proposal. A conflicting binding or digest rejects the import. Run and job
checkpoints can advance or disappear independently.

Each run that publishes evidence adds a private ledger file. A published batch
can add an empty change row. A proved repeat that reuses existing evidence adds
no row or shard. Published receipts remain available by their original run ID.
A clinical raw batch may carry `retired.json`
(`murph.clinical-raw-retirement.v1`). It binds the batch manifest's digest and
lists manifest resource files and downloaded attachments that were deleted as
copies of evidence kept elsewhere on the same connection, or as search pages
that hold no resources. For retired rendered documents, `contentDigests`
records the content digest beside the manifest so later syncs can prove an
unchanged re-render against the retired copy without keeping it on disk. A regenerated summary or note counts as a copy of a
kept one with the same content digest. An earlier version of an Epic summary
counts as a copy of a newer kept version of the same document whose content
can be read: Epic renders every summary again with the chart as it is now, so
only the newest version is kept, with any version a reader still names.
Validation accepts
those listed files as absent, including where an event revision names one;
every other manifest rule still applies. The hosted pass that writes it retires
only copies from earlier retrievals that no record's current revision, receipt,
live repeat locator, active enrichment job or minimized document names, except
that a document copy named only by live records or facts can also retire once a
kept copy holds the same content (recording its content digest when rendered).
Dated `bounded-window` slices write no repeat locator and legacy ones do not pin
older batches; the standing quiescent cleanup pass also prunes legacy
`bounded-window` repeat-evidence entries, terminal enrichment job files whose
root batch has a valid manifest-bound `retired.json` (and is referenced by
neither `pending.json`, pending hosted enrichment mailbox wakes, nor surviving
repeat evidence), and unreachable `extraction-v4` cache directories once
enrichment is quiescent (failing closed on active enrichment, symlinks, or
unreadable state). For attested `epic-fhir` retrievals, repeat-page comparison,
keep proof, structured enrichment attestation, raw retirement proof, and Core's
retrieval-reread comparison preserve exact raw-token equality first and accept
pairwise strictly-forward `effectivePeriod.end` progression (tracking elapsed
wall-clock time within +/-1 day + 1 h) only on retrieval-dated
(`meta.lastUpdated` absent) `social-history` (`observation-category`) Smoking
Status (`LOINC 72166-2`) observations whose `end` is a bare `YYYY-MM-DD` date
strictly after `start`'s stated calendar date and within +/-1 day of `fetchedAt`;
non-Epic providers, same-revision conflicts, backward `end` moves, unchanged
historical dates, `meta.lastUpdated`-versioned records, and any clinical or note
edit still compare strictly verbatim, and kept structured sources retain the
active parent's source identity so enrichment never re-extracts or resurrects
deleted/moved facts. Runtime pin scanning and cleanup marker I/O open files with
`O_NOFOLLOW` inside verified vault-contained directories, pin mailbox-held
enrichment batches during raw retirement, and check retry backoff before reading
completion markers.
A deleted
source record's current revision counts, since the import's keep proof and
parser holds read the page it cites. An earlier revision, or a withdrawn fact
(a deleted record with a facet), names only what an earlier read cited: the
facts of a superseded document, for example. When no kept file holds an attachment, its
newest copy stays and holds the older ones. Each connection's latest retrieval
stays whole. A later pass may retire more from a batch: it replaces the batch's
record, guarded by its exact bytes, with one listing every retired file and
preserving earlier content digests. It runs again
after any sync that stores a batch, when its rules change, and at least weekly.
V1 readers ignore additive fields at every level. Replay
stops on an unfamiliar schema version and requires a compatible reader before
the batch can proceed. Deploy Core
readers before enabling receipt-writing imports. Earlier runtimes ignore the
additional shard and preserve it in encrypted workspace snapshots. They can
continue importing without writing receipts. A receipt-aware reader treats
missing history as unproved. If a previous runtime committed a batch, replay
under a receipt writer can produce an empty receipt indistinguishable from a
proven no-change result. Notifications may trust only freshly admitted runs whose pinned protocol
requires a receipt writer on every retrieval and enrichment path. During rollback, retain the shard and require
receipt-capable runners wherever complete evidence is needed. App counts retain
their existing wire contract. Web outcomes, orchestration and diagnostics carry
no receipt contents.

### Daily record texts

The production daily sweep reads the promoted runner and serving port revisions
over the authenticated control channel. Missing, mixed or old readers keep
ordinary daily imports silent. Setting `CLINICAL_DAILY_NOTICE_ADMISSION_PAUSED=1`
on Web stops new pins while existing replies retain their readers.

Under the member lock, a replacement connection needs a persistent grant,
current OpenAI approval and a complete whole-history import in its current
credential epoch. A successful full catch-up can establish a missing baseline.
The baseline import itself stays silent. With record texts enabled, Web
freezes the credential epoch, message revision, verified participant, assigned
line, direct home chat and approved notice versions on the new receipt-required
run. Member starts, off, legacy grants and older runs remain silent through late
enrichment. Web never upgrades a run after creation.

A signed, write-fenced callback can attest a committed change for one run.
Web accepts its terminal outcome before publishing a pointer. A private
enrichment page can supply the first proof before or after that outcome.
The run row retains publication through queue cleanup. Private scheduling leaves coverage open.
Missing and empty evidence leave the member's conversation alone.

Off suppresses publication. When texts are on, the runtime stages one scheduled
assistant job per eligible run. Immediately before the turn, the scheduler reads
the frozen visible changes and verifies the current event revisions. It gives
the reviewer up to 32 current event IDs and actions. A run with no current
visible changes produces no new message. A fresh review waits for restored model allowance.
An unavailable model backs off and retries. Both holds stay silent and current
authority and the 24-hour expiry apply before any retry. Web binds the first
durably saved private reply to the originating run. Replays drain that reply under the original
bubble keys even when model allowance is exhausted. A restore missing the bound reply ends silently. Only the newest
eligible run for a connection can deliver. Its notification expires 24 hours
after the import is accepted.

The review uses
the exact verified private thread frozen at admission, including when Linq
selects RCS or SMS. No second consent step is required. A signed delivery
receipt may carry the text through Web memory. Web verifies it and drops
the text before persistence, logging, tracing or Temporal. Web excludes
clinical deliveries from terminal retry before reading provider message parts.
A definite terminal failure consumes an attempted occurrence. Admissions require revision 4 at Web, runner and port.

### Bounded repeat import

A member has at most twenty sources and one unfinished retrieval per source.
Completed generations no longer impose a lifetime import limit. A hosted SMART
retrieval compares each fresh query slice with previously admitted evidence
before publishing another immutable batch chain.
The comparison verifies source authority, complete page and document contents,
resource revisions, document availability, canonical reconciliation, overlap
proof and the terminal enrichment job. Retrieval retries linked downloads before
this comparison. A still-unavailable attachment or still-ineligible parent can
retain its hold. A newly available download goes through ordinary publication
and enrichment admission. The enrichment owner checks cached proposals against
current facts under the retained parent revision. Reuse requires zero records
to apply and proof that the same items still have the same holds. A later
slice of the same retrieval can withdraw another source's canonical fact, and a
fresh job plans after the whole retrieval. A blocked job therefore reuses only
holds that its own source decides. A completed job reuses a match on another
source's fact only when the grant keeps `offline_access`, which Web records only
with an issued refresh token. The next whole-history retrieval, at most a week
later, rechecks the page. A one-time import publishes it instead. If another
source withdraws a conflicting or matching observation, the fresh job can apply
the document fact. Missing proposals, extraction
failures and ambiguous hold identities go through ordinary publication.
Provider search warnings still produce partial outcomes with the current run
ID, fetched-page counts and frozen slices. The first new-runner publication
establishes a reusable baseline for existing vaults.

During pagination the runner saves the accepted cursor, page bytes and document
progress in the workspace. A foreground yield, retry or restart continues with
the next outstanding request. A verified slice advances coverage and preserves
the last physical batch as the predecessor. A changed successor publishes the
saved prefix in order, using the live run's authorization. If credentials
expire during a document request, the runner returns the counts with
`authorization-required`. A redelivered current run returns its saved outcome
even if later evidence would change a fresh comparison.

An older runner can resume from the ordinary v4 checkpoint at the first
pending page and may publish another copy. If it commits that page before
saving its cursor, the upgraded runner replays the occupied batch before
allocating a slot to another slice. An unreadable comparison also falls back
to v4. An obsolete wake discards its checkpoint even if its format is newer.
If the live cursor is unavailable after multiple speculative pages, the
checkpoint carries a pagination warning because the provider may replace URLs
Web already counted.
Original pages, attachments, terminal jobs, change receipts and witnesses remain
at their published paths. A correction can cost a complete affected slice.
Repeated unchanged facts use existing canonical idempotency; newer comparable
corrections use existing revision handling. A fresh authorization increments
both generation and credential epoch under the member lock. Old callbacks,
patient/source changes and stale outcomes cannot replace that generation.

HTTP 401 transitions the current credential version and run to authorization-required.
An expiring token first attempts renewal when persistent authorization exists. HTTP 403 marks
only that family unavailable.
429/5xx and transport failures are retryable; malformed pages, escaped
pagination fail closed. Configured bounds preserve already-completed valid slices.

Longitudinal care-plan searches include Epic's required `category=38717003`.
The query fingerprint versions this correction; already-frozen runs retain their
original request identity, and a fresh import uses the corrected category.
See [Epic's CarePlan specification](https://fhir.epic.com/Specifications?api=1065).

## Epic client authentication and sandbox proof

The directory selects the registration environment. The existing automatic client ID selects new starts. Hospital-approved providers use the separate approved registration and skip the Basic map. For other providers, selecting the public ID starts with the organization's Basic credentials when available, including when the Basic and public IDs are the same. Selecting the asymmetric ID starts with the signer. New starts bind the production or sandbox registration, authentication method, hospital-approved policy, original FHIR base, brand label and permitted families inside the encrypted verifier. The callback validates the saved base hash and token origin before exchange. Renewable grants carry the registration profile inside the existing encrypted refresh payload. Renewal checks the saved token endpoint against the encrypted connection base. A bound Basic profile also saves a SHA-256 fingerprint of the client ID and secret. Changing the secret requires a new authorization. A missing registration, mismatched method or mismatched Basic fingerprint fails before token egress. Historical callbacks retain the directory and base-hash check. Historical grants retain Epic client-ID resolution using the original fixed sandbox namespace and per-brand Basic lookup. A selected asymmetric ID must be distinct from the public, hospital-approved and applicable Basic IDs. Signer failure stops the request before token egress.

| Web configuration | Production | Sandbox |
| --- | --- | --- |
| Existing start selector | `EPIC_SMART_CLIENT_ID` | `EPIC_SMART_NON_PRODUCTION_CLIENT_ID` |
| Public ID retained across a switch | `EPIC_SMART_PUBLIC_CLIENT_ID` | `EPIC_SMART_NON_PRODUCTION_PUBLIC_CLIENT_ID` |
| Asymmetric registration ID | `EPIC_SMART_ASYMMETRIC_CLIENT_ID` | `EPIC_SMART_NON_PRODUCTION_ASYMMETRIC_CLIENT_ID` |
| **Secret**, RSA private key in PEM format | `EPIC_SMART_PRIVATE_KEY_PEM` | `EPIC_SMART_NON_PRODUCTION_PRIVATE_KEY_PEM` |

Production leaves the global start selector on the public ID. Native automatic
starts use the configured asymmetric registration by default and collect any
missing processor approval before SMART discovery. The exact FHIR base URLs in
`apps/web/src/lib/clinical-records/epic-legacy-app-bases.v1.json` still reject the
replacement app and keep the global selector. The effective base includes any pin
on an existing connection. Browser starts keep the global selector because
processor approval requires a native bearer. Per-organization Basic and
hospital-approved registrations retain precedence. Without a configured asymmetric
ID, every other start keeps the global selector. Saved callbacks and refresh grants
keep the registration they were made with; a reconnect selects afresh, so it moves
an unlisted connection to the signed registration. Keep the signer and ID pins
available for saved callbacks and grants.

To check a portal, post one assertion signed with the real production key and a
dummy code to its token endpoint. `invalid_grant` means the portal verified the
client; `invalid_client` means it did not. On 2026-11-30 this check covered all
466 production token endpoints behind the 779 directory bases, and only the
listed bases' 8 endpoints rejected the replacement app. Remove a base from the
list once it answers `invalid_grant`, and add any portal that starts rejecting it.

A portal that accepts the replacement ID at authorization can still be unable to
verify its assertions. To tell why a portal rejects it, post one assertion for the
replacement ID, signed with a throwaway key under an unpublished kid and a dummy
code, to that portal's token endpoint. A usable portal answers `invalid_client`
within a few seconds and fetches the production JWK Set URL meanwhile. The CDN
request log shows an `Epic-Interconnect` agent. A portal that cannot reach the URL
takes 10 to 14 seconds and rejects every real exchange the same way. It usually
makes no fetch. One portal's fetch reached the CDN while its answer still took
11 seconds; treat that the same. Probe portals one at a time, because parallel
probes can slow a usable portal into that range. Web logs
`clinical_token_exchange_rejected` or `clinical_token_refresh_rejected` with the
authentication method and the provider's time to headers.

For a portal that cannot fetch the URL, open Review & Manage Downloads in Epic.
Set that organization's production download to Other, then JSON Web Key Set, and
paste the published production set. Epic allows up to 12 hours for activation
unless the organization runs an ad-hoc client sync. Since 2026-11-29 these Epic
organizations use a pasted set: Piedmont Healthcare (1157), AdvantageCare
Physicians (1108), Prime Healthcare (611), ECU Health (986), Ann & Robert H.
Lurie Children's Hospital of Chicago (901), TMC Health (2064), Lexington Health
(1283), Eskenazi Health (488), Montefiore Health System (947) and CommonSpirit
Health National (700). The last six answered `invalid_client` quickly to a
signed assertion from the real key without fetching our set. Rotation must
update every pasted set as well as the published file.

Until the public ID is pinned, Web treats the active ID as public. Staging a distinct asymmetric ID leaves existing public and Basic starts available. Switching the selector before setting either pin looks identical to changing the legacy public ID. Web derives the signing kid from the one matching RSA public key in that environment’s committed set. Signing material belongs in hosted secrets. The local proof reads the sandbox PEM by path.

Deploy Web with `CLINICAL_RECORDS_WRITE_GRANT_PROFILES` unset, allowing every callback and refresh worker to read both shapes. Once traffic is on compatible readers, set it to `1` for new starts. The writer can be disabled again. Keep the compatible reader and registered credentials while bound callbacks or grants exist. Publish refreshed location tuples only after the compatible artifact reader is deployed.

**Register the sandbox-only draft.** Choose Patients, incoming OAuth 2.0, standalone SMART v1, FHIR R4 and S256 PKCE. Select USCDI v3 automatic distribution and the 44 APIs with `automaticDistribution: true` in `epic-registration.v1.json`. Check **Is Confidential Client**, **Requires Persistent Access**, **Uses Rolling Refresh Tokens** and **Can Have Indefinite Access**. Choose asymmetric JWT authentication with the app-level non-production JWK Set URL. Available durations depend on MyChart configuration. Register the non-production JWK Set URL at a stable anonymously accessible HTTPS staging origin under `/.well-known/epic/sandbox.jwks.json`. Register the exact sandbox redirect `https://127.0.0.1:8443/callback`. Save and mark Ready for Sandbox.

**Qualify Epic on demand.** Use Node from `.nvmrc`, a hydrated checkout, a generated Web Prisma client, Playwright Chromium and local PostgreSQL on port 5432. Set `EPIC_SMART_NON_PRODUCTION_CLIENT_ID` from the confidential sandbox registration. Place its signer and the loopback TLS certificate/key in the local Epic configuration directory as `sandbox-private.pem`, `loopback-cert.pem` and `loopback-key.pem`. The proof checks the client fingerprint, sandbox JWKS, exact OAuth endpoints and published patient binding before clinical reads.

```sh
pnpm -s clinical:sandbox-proof --vendor epic --patient fhircamila
```

Use `fhirderrick` or `fhirdesiree` for the other published accounts. With `--interactive`, use the selected synthetic login and grant offline access in the visible browser. A challenge or uncompleted login ends the run. The proof runs one account at a time, for at most nine minutes. Web has 100 requests before restart and 140 afterward. Each browser consent has a separate 160-request ceiling. After restart, Web checks the rotated grant with a Patient read. The normal import-again action obtains fresh consent for the second full generation. One due daily generation follows. Each run owns a fresh migrated database, an encrypted grant and a disposable vault. The summary reports the revision, time, last stage, outcome and available counts. Local structural FHIR fixtures go under the ignored `.tmp/clinical-sandbox/fixtures/`. The files retain resource types, pseudonymous identifiers and recognized status values. Keep them private pending redistribution review.

The protected `clinical-epic-sandbox` dispatch accepts one account through **2026-12-04 UTC**. Configure a main-only GitHub environment with required reviewers. Set environment secrets `EPIC_SMART_NON_PRODUCTION_CLIENT_ID` and `EPIC_PROOF_SANDBOX_PEM` after the trusted revision lands. The job creates an ephemeral loopback certificate and removes its private scratch directory on exit. Use the weekly Sunday reset and quarterly maintenance windows when interpreting vendor availability.

**Deployment and rotation.** Prove the sandbox first. The production set holds one verification key whose private half exists only in hosted secrets. For production activation, publish distinct production keys, register the callback and JWK Set URL, and check anonymous HTTPS/CDN visibility. Pin the current public ID first. Confirm per-organization distribution in Epic, and list any base that still rejects the replacement app. Set the matching signer on every Web instance before the asymmetric ID, because setting the ID turns on signed native starts at every unlisted production base without Basic or hospital-approved credentials. Keep the active ID on the public ID: switching it to the asymmetric ID would also send browser starts, Basic brands and the listed portals to the signed registration. For rotation publish old and new kids together, including in each pasted organization set. Allow for the CDN and Epic’s default 29-hour cache, switch signers, drain old instances and keep both keys through the maximum assertion lifetime (five minutes) plus clock skew. To roll back new native starts, deploy Web with the signed default reverted or with the affected bases added to the list. Removing the asymmetric ID would also break saved signed callbacks and grants. Keep both ID pins, profile readers, matching signers and published keys until outstanding signed sessions and grants have drained. Check revocation and overlapping-kid rotation separately with the owner.

Epic documents `jku` as optional for registered JWK Set URLs. Web omits it and sends RS384, JWT type, and the published kid. Each request gets a fresh identifier and the exact token endpoint as its audience. Web backdates `iat` and `nbf` by 60 seconds for clock skew and sets `exp` 120 seconds after signing. The 180-second assertion lifetime fits Epic’s five-minute limits from both claims and from receipt. See the frontend confidential JWT exchange, JWT refresh, Creating a JWT and Key Rotation sections of the [Epic OAuth 2.0 Specification](https://fhir.epic.com/Documentation?docId=oauth2).

## Secure patient sandbox

The hidden `oracle-sandbox` entry resolves only for a member listed by exact ID in
`CLINICAL_RECORDS_ORACLE_MEMBER_IDS` with `CLINICAL_RECORDS_ORACLE_STARTS=1`; the
general-rollout value `*` admits every member to production Oracle starts but never
to the sandbox entry.
New Oracle sessions also require `CLINICAL_RECORDS_WRITE_GRANT_PROFILES=1`.
Switching either writer flag off preserves outstanding callbacks and refreshes.
Keep compatible readers, the sandbox signer and its public keys available for
the lifetime of those grants. The disabled switch pauses provider traffic.

Register a separate confidential Patient, Offline, SMART v1 app for Millennium
FHIR R4 with patient read scopes, patient launch, OpenID and fhirUser. Set its
redirect to `https://127.0.0.1:8443/api/clinical-records/oauth/callback`.
Publish the committed `/.well-known/oracle/sandbox.jwks.json` on a stable,
anonymously accessible HTTPS staging origin. Register and test that URL on the
sandbox app's Cerner Central system account.

On the proof machine, inject `ORACLE_SANDBOX_SMART_CLIENT_ID` privately and
`ORACLE_SANDBOX_SMART_PRIVATE_KEY_PEM` from the local sandbox PEM. Set both
writer flags to `1`, allowlist the test member and leave
`CLINICAL_RECORDS_ORACLE_DISABLED` unset. From a hydrated checkout, run

```sh
pnpm --dir apps/web -s oracle:sandbox:offline "$MEMBER_ID" \
  "$STAGING_ORIGIN/.well-known/oracle/sandbox.jwks.json" "$TLS_CERT" "$TLS_KEY"
```

Supply a locally trusted TLS certificate for 127.0.0.1 and its matching key.
Sign in with a synthetic sandbox patient and grant offline access. The proof
checks discovery, code exchange, refresh, a read of the original Patient, and
each catalog Encounter search with and without its daily window.
The hosted-local Web writer uses the same registration with its public origin
set to `https://127.0.0.1:8443`. Keep the credentials in the local Web process.

## Daily checks with persistent access

The existing signed device-sync recovery sweep admits at most twenty due
clinical sources sequentially. It performs no FHIR egress. Admission checks product
access, warms mailbox crypto outside the transaction, then locks the member and
rechecks suspension, health-data consent, the latest run and the due time.
A due check can replace an open run after a full day without request activity.
Supersession commits with the new run and wake. A retired query is skipped.
If all queries have retired, polling ends and the source offers sign-in again. It creates the next generation and the existing durable mailbox wake in
one transaction; mailbox recovery owns failed signals. Due rows that cannot be
admitted back off one day for ineligibility or 14 minutes for a transient failure.
Clinical failures are logged independently of the device sweep response.

Checks start no sooner than 24 hours after the previous check. Native date
filters already supported by the policy use a seven-day overlapping window,
ending one day ahead. Queries without those filters keep whole-family coverage.
Every seventh generation restores whole-family searches to find backdated
corrections. This is clinical-date polling, not an authoritative modification
feed: historical changes can wait for a full check and unsupported provider
results remain partial. Existing request, byte, pagination and attachment limits
still apply. No FHIR subscription or new cron owner is added.

Refresh payloads contain client ID, pinned token endpoint, scopes and refresh
token, encrypted under the connection/member/token-version identity. A 60-second
lease serializes rotation. Token exchange and crypto happen outside DB locks;
persistence rechecks consent, member status, generation, credential epoch and
lease ownership. A failure before sending the refresh request releases its lease for retry.
Explicit 429/5xx responses can retry; an ambiguous exchange or
abandoned lease requires reconnecting instead of replaying a possibly consumed
token. A changed patient or narrowed grant also fails closed. Disconnect and
consent withdrawal clear refresh material, leases and the next-check timestamp.

Identical document bytes/page reuse versioned extraction proposals in private
runtime state. Source integrity, current parent eligibility, overlap decisions,
canonical writes and readback still execute for each import. Cache contents do
not assert that records were already applied. Document downloads and raw source
retention still occur; this is a reduction in model work, not a zero-cost check.

The records page reports the last and next check and links to account
data/privacy controls. Disconnect
retains imported evidence. Deleting one hospital's complete historical evidence
is not implemented; account deletion remains the existing full-erasure workflow.

## Privacy lifecycle

Health-data withdrawal fences admission immediately through the existing
member consent owner. Clinical cleanup is scheduled before runtime-stop
reconciliation, so a failed stop cannot skip credential/session invalidation
and run cancellation. Cleanup takes the same member lock and rechecks for a
newer consent grant before mutation. Callback persistence also checks member
suspension after locking. Network and crypto preparation remain outside the
persistence transaction; mailbox sealing reuses the prewarmed ingress root. A timestamped
`needs_reauth` run without outcome counts still has unfinished finalization:
disconnect and withdrawal cancel it immediately. An ordinary reconnect can proceed after the receipt grace. Runs with
finalized counts retain those results; late outcomes cannot alter a new generation.

Account deletion removes requests, runs, OAuth sessions, intents and encrypted
connections. Normal vault export never exposes control-plane credentials.

## Deployment

Apply the expand migration, then deploy the callback reader and scoped browser invalidation to every serving Web instance. Release the iOS caller after those readers converge. Once app starts are enabled, the Web rollback floor includes the callback and bridge readers for tagged native states and earlier stored returns. Keep the expanded schema during rollback.

Deploy the lifecycle Web reader and generation-fenced transitions first. Existing Cloudflare and
runtime versions already understand the unavailable replies and permanent outcome errors.
The recovery behavior requires this Web version. Rolling back to PR 1 preserves stored rows,
but restores the old reconnect blockers. Keep at least the PR 1 native callback reader while
app sessions exist. No migration, runtime writer release or backfill is required.

Recheck the bounded production aggregate for retained connections, runs,
requests and unconsumed OAuth sessions before removing old hosted readers.
The implementation-time aggregate was zero; that is not a rollout-time proof.
Deploy the additive binding/default migration and compatible Web reader first,
then the current Cloudflare/runner contract. Drain older runner work before
admitting v3 checkpoints; v3-capable runners are the workspace rollback floor.
Do not revert to a runner that cannot read a retained checkpoint.

The four obsolete connection columns and duplicate run family list are removed
from Prisma's reader. Their physical deletion lives in the existing postdeploy
contract-migration lane, never the predeploy Prisma path. Invoke that lane only
with its exact current-production deployment proof after older Web readers
have drained. That Web deployment is then the rollback floor. The drop has
bounded lock/statement timeouts and requires no data backfill. Until it runs,
extra columns with defaults are harmless to both readers. Postdeploy checks:
current Web/Worker/runner versions, no old active runs, ordinary pagination,
saved partial counts, and a same-patient repeat import. Keep signed runtime
fencing throughout; no direct provider-access fallback.

The existing public registration uses incoming OAuth 2.0 for Patients, R4 and S256 PKCE. The default app must select **USCDI v3 automatic distribution**
and contain only the reviewed default registration set. The exact registration
matrix, official-source cross-check, conservative exclusions, client-ID setup
and feature flag are owned by
[`epic-automatic-distribution.md`](../references/epic-automatic-distribution.md).
Filtering runtime queries does not make an existing manually distributed app
automatic; provision the correctly registered app before public authorization.

The default-empty `EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS` feature flag names
only organizations that have provisioned the separate broad app. Listed
organizations require the corresponding `EPIC_SMART_HOSPITAL_APPROVED_CLIENT_ID`
or `EPIC_SMART_HOSPITAL_APPROVED_NON_PRODUCTION_CLIENT_ID`, without fallback.
A change in the provider’s hospital-approved policy during authorization fences the callback. Switching the automatic start ID preserves callbacks for registered IDs.
Disabling a provider blocks subsequent gated page and document egress, including
old frozen plans, without deleting saved records or rewriting their identities.

Resource families without a canonical mapper remain patient-bound raw evidence
with an explicit review decision. Binary and Media remain supporting reads,
not primary searches. A partial grant without Binary access preserves primary
records and reports linked bodies unavailable. Persistent access follows the
portal grant described above; hospital-approved broad imports remain one-time.

The following describes full-catalog capabilities; only variants classified as
default in the registration matrix run without the hospital-approved flag.
[Media.Read (Study)](https://fhir.epic.com/Specifications?api=10989) and
[Binary.Read (Study)](https://fhir.epic.com/Specifications?api=11002) support
the key diagnostic images linked from DiagnosticReport, including cardiology
and endoscopy JPEG/PNG images. Media read permission is requested when
DiagnosticReport is requested; it remains separate from primary-family access.
The document catalog requests lifetime clinical notes, lab narratives and
pathology reports through the shared `clinical-note` search; imaging reports,
external CCDAs, outside notes, generated `summary-document` CCDAs, submitted
`questionnaire-response` PDFs, correspondence and handoff reports have their
own category searches. Explicit category searches also request native stored documents and scans,
clinical reference materials, advance directives, and MDS, HIS, OASIS and
IRF-PAI assessments. Each subtype must be
registered even where Epic shares a request URL. These search and body contracts
are documented in Epic's [clinical notes](https://fhir.epic.com/Specifications?api=1048),
[lab documents](https://fhir.epic.com/Specifications?api=10133),
[generated CDAs](https://fhir.epic.com/Specifications?api=10506),
[questionnaires](https://fhir.epic.com/Specifications?api=10436),
[correspondence](https://fhir.epic.com/Specifications?api=10244),
[handoff](https://fhir.epic.com/Specifications?api=10131) and
[MDS](https://fhir.epic.com/specifications?api=10284),
[native documents](https://fhir.epic.com/Specifications?api=10310),
[clinical references](https://fhir.epic.com/Specifications?api=10318),
[advance directives](https://fhir.epic.com/Specifications?api=40299),
[HIS](https://fhir.epic.com/Specifications?api=10129),
[OASIS](https://fhir.epic.com/Specifications?api=10127) and
[IRF-PAI](https://fhir.epic.com/Specifications?api=10287) specifications.
Epic's IRF-PAI request-parameter table names category `IRFPAI`, while its sample
request names `IRF-PAI`. Both documented spellings have separate lifetime
queries sharing one API registration; an unsupported spelling remains an
explicit incomplete slice for that provider.
The unfiltered DocumentReference search only includes subtypes whose required
parameters are valid; it cannot substitute for these category searches.
Native-document metadata can describe documents stored in an external system,
but Epic does not return their binaries. Outside clinical notes can similarly
omit embedded media.
Generated CDA searches are limited by Epic to 80 per patient per day. They
produce summaries from current clinical content, not an archive of every past
CDA version. Binary search APIs are for Bulk FHIR clients; this patient app uses
[Binary reads](https://fhir.epic.com/Specifications?api=1044). Non-patient scanning
workflows, provider photos and administrative documents are not queried.
[Prior-auth supporting binaries](https://fhir.epic.com/Specifications?api=11398)
are explicitly unavailable to patient-facing applications.
Patient-facing security, unavailable provider subtypes and explicit incomplete
outcomes still limit coverage; the catalog does not assert that every record in
the hospital is exposed.

Epic recommends a separate localhost-only
test app that is never activated. Register the callback with the actual local
port, for example
`http://localhost:3000/api/clinical-records/oauth/callback`, and set
`EPIC_SMART_NON_PRODUCTION_CLIENT_ID` to Epic's non-production client id. The
curated sandbox FHIR base is
`https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4`.

Before production authorization, add the exact HTTPS callback
`https://www.withmurph.ai/api/clinical-records/oauth/callback`, keep Automatic
Client Distribution set to `USCDI v3` for the default app, complete Epic's Data Use Questionnaire,
mark the app ready for production, allow automatic client distribution, and set
`EPIC_SMART_CLIENT_ID` to Epic's production client id. Preview hosts need their
own registered callback and the non-production client id. A missing exact
client id fails closed before redirect.

## Deliberately deferred

- TEFCA/QHIN participation, CLEAR-style identity proofing, record-locator
  services, and automatic nationwide provider discovery.
- Email scanning for portal/provider inference.
- Additional vendor adapters beyond Epic, Oracle Health and athenaOne. The latter two have separate rollout controls and require vendor qualification.
- Runtime requests to refresh public directories and provider-specific data erasure.
- Claims-based matching or promises that the result is a complete legal
  medical record.
