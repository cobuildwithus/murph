# @murphai/murph

Typed `vault-cli` commands for the hosted Murph runtime and operators. Members use hosted channels and the iOS app; this package does not install a local Murph product or setup wizard.

Runtime: Node `>= 24.22.1`.

[Repository](https://github.com/cobuildwithus/murph) · [Architecture](https://github.com/cobuildwithus/murph/blob/main/ARCHITECTURE.md)

## Vault operations

When you need to read from the vault, use this chooser:

- `vault-cli show <id>` for one exact canonical read id, including stable family ids such as `meal_*` or `doc_*`
- `vault-cli list` for structured filtering by family, kind, status, stream, tag, or date range
- `vault-cli search query "<query>"` for fuzzy recall or remembered phrases; `--text "<query>"` remains valid for explicit callers
- `vault-cli timeline` for chronology across journals, events, assessments, and sample summaries
- `vault-cli memory show` plus targeted `vault-cli knowledge ...` reads for saved user context
- `vault-cli wearables day` or `wearables ... list` for semantic wearable summaries
- `vault-cli export medical-summary` for a PDF of the member’s clinical summary. It returns a vault-relative file ref for private delivery, or a null ref when there are no records.
- family `manifest` commands for immutable import provenance

Clinical runtime imports save source statements as note events with a typed
`clinicalFact` object. `clinical-note payload-schema` describes the fields for
`clinical-note import-json --input @fact.json`; `show <event-id>` reads them back.
Use `search query "<question or finding>"` to locate them, or
`list --tag clinical-fact-family-history` to filter runtime facts by category.
A null clinical date means unknown, even when the containing note has a
documentation timestamp.
Missing units stay absent, and source history does not establish a current
diagnosis or a dose taken. Imports with the same external reference replay
through the canonical event owner.

Use `intake import answers.json --assessment-type clinical-observation` to
preserve structured questionnaire answers or dated provider history without
turning them into current diagnoses or medication use. Add
`--questionnaire-slug <slug>` when the questionnaire is known and repeat
`--related-id <canonical-id>` to link source records. `intake show <id>` returns
the original structured responses; `search query "<question or finding>"`
and `timeline` help retrieve them later. These options classify the supplied
JSON; they do not extract facts, validate medical claims, or deduplicate imports.

Use `memory show <id> --record-only` when verifying an exact known memory
record. It returns that record and its metadata without the whole document;
`memory show --compact` still returns all saved facts for context and conflict
checks. Add `--compact` to memory mutations for the exact affected record plus
the created/existed outcome; canonical persistence is unchanged.

For `wearables activity list`, omit detail flags for day totals, use
`--include-workout-summaries` for individual workout facts, and use
`--include-workout-details` when lap/split rows are needed. Summary workouts
mark `splitsOmitted: true`; this does not mean no splits exist. Full detail wins
when both flags are supplied. Choose the needed level before the first read.

Canonical CLI writes expose typed args and options. Raw structured payloads use explicitly named JSON escape hatches instead of hiding behind canonical add/save commands:

```bash
vault-cli capture add --media ./left-forearm.jpg --label mole-left-forearm --vault ./vault
vault-cli capture import-json --input @captures.json --vault ./vault
vault-cli meal import-json --input @meal.json --vault ./vault
vault-cli measurement import-json --input @measurement.json --vault ./vault
vault-cli workout import-json --input @workout.json --vault ./vault
vault-cli workout format import-json --input @routine.json --vault ./vault
```

To make later conversational workout capture use one duration when a report
omits it, save or clear the canonical default:

```bash
vault-cli workout defaults show --vault ./vault
vault-cli workout defaults set --duration 60 --vault ./vault
vault-cli workout defaults set --clear-duration --vault ./vault
```

Positional workout text is preserved only as the note. Pass facts stated in the
current report through typed flags such as `--duration`, `--type`, and
`--distance-km`; an explicit typed duration wins over the saved default. If
typed state is unset, ordinary capture also promotes one unambiguous legacy
workout default from saved Preferences; conflicting legacy records are never
applied. Structured imports remain explicit and never use capture defaults.

When you need route distance or duration between two points for a run, walk, ride, or hike, use:

```bash
MAPBOX_ACCESS_TOKEN=... vault-cli route estimate "123 Example St, Melbourne VIC" "St Kilda Beach" --profile walking
```

Add `--elevation` when you want an approximate elevation summary. Geometry stays omitted unless you opt in with `--geometry`, and walking lookups can now resolve hiking POIs such as trailheads or huts through temporary Mapbox Search Box fallback without persisting that lookup data in Murph state.

For durable local synthesis that should keep adding up inside the vault, use the derived knowledge wiki commands:

```bash
vault-cli knowledge upsert --title "Sleep notes" --body "# Sleep notes\n\nMagnesium looked helpful for sleep continuity.\n" --source-path research/2026/04/sleep-note.md
vault-cli knowledge search "sleep magnesium"
vault-cli knowledge list
vault-cli knowledge lint
```

## Activity check-ins

Device-activity automations accept `--device-source garmin`, `oura`, or `fitbit`,
alongside the existing `whoop` and `whoop_v2` filters. Omit the source filter to
match activity from any provider. The Fitbit filter recognizes both current
Google Health imports and legacy Fitbit imports. Use `automation edit` with
`--trigger-kind deviceActivity --device-source <source>` to change the selected
source on the same automation; its activity cursor restarts at the edit time.

## What you get

- a file-native health vault with canonical writes owned by `@murphai/core`
- canonical memory and automation commands used by the hosted assistant
- a non-canonical derived knowledge wiki you can upsert and inspect under `derived/knowledge/**`
- inbox capture, assistant attachment evidence, and parser-driven audio/video transcription through runtime services
- optional local device sync through the bundled workspace-private `packages/device-syncd` runtime

`@murphai/murph` ships the runtime and operator CLI. The wider monorepo also contains hosted control and execution apps plus many workspace-private owner packages, but the public npm surface is intentionally small: `@murphai/murph`, `@murphai/contracts`, `@murphai/hosted-execution`, and `@murphai/gateway-core`.

## From source

If you are developing from a checkout instead of installing the published package:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm vault-cli vault stats --vault ./vault
```

For package-local CLI iteration, use the source-first test lane:

```bash
pnpm --dir packages/cli test
```

For the explicit built-runtime and package-shape acceptance lane, use:

```bash
pnpm --dir packages/cli verify
# or the repo-composed CLI acceptance entrypoint
pnpm verify:cli
```

## Config defaults

The CLI supports incur's built-in config loading for command option defaults. By default it searches `~/.config/murph/config.json`.

Those incur config defaults are local CLI convenience only. Hosted execution does not snapshot or honor `~/.config/murph/config.json`; portable runtime behavior must live in canonical vault state or typed operator config under `~/.murph/config.json`.

- `vault-cli --config <path> ...` selects an explicit config file
- `vault-cli --no-config ...` disables config loading for a single run
- the published package now ships Incur's native `config.schema.json` so editors can validate and autocomplete those config files

Config files only supply command `options`, following incur's nested `commands` shape. For example:

```json
{
  "commands": {
    "init": {
      "options": {
        "vault": "./vault"
      }
    }
  }
}
```

The shipped schema is the direct Incur output for config defaults only. Command help text, hints, examples, and agent-facing discovery stay on Incur's normal `--help` and `--llms` surfaces instead of a Murph-specific schema extension.

To refresh the shipped schema artifact from the built CLI entrypoint during package work:

```bash
pnpm --dir packages/cli gen:config-schema
```

`vault-cli memory set-demographics --age 39 --as-of 2025-12-31` saves the
member's dated statement. Use `--birth-year 1986` for an explicit year and
`--biological-sex female|male` only for explicitly stated biological sex.
Omit fields to preserve them; `--clear-birth` clears all birth facts and
`--clear-sex` clears sex. A conflicting saved DOB returns a rejected,
unresolved receipt; a year never invents DOB month/day. Generic Identity
memory corrections share this validation. The existing memory family is wired
through the command registrar, manifest, lazy dispatcher and family routing;
regenerate schema/types/skill hash with the command above after changes.

## Maintainer notes

The package exports only the root CLI runtime entrypoint and exposes the `vault-cli` binary. Assistant helper APIs stay in workspace-private owner packages such as `@murphai/assistant-engine` and are bundled into the public tarball when the CLI runtime needs them.

Machine-facing callers should rely on incur's native envelope via `--full-output --format json` instead of a Murph-specific wrapper contract.

The CLI owns the hosted command graph, routing, and built `vault-cli` launcher.
Assistant and shared usecase APIs live in workspace-private owner packages.

## Hosted distribution

All workspace packages are private. npm publication, package release notes, and
version/tag release scripts are retired. The public repository and Apache-2.0
license remain. The Cloudflare runner assembles its CLI from the workspace with
an explicit dependency closure in `apps/cloudflare/scripts/runner-bundle-contract.ts`.
Package `files` lists remain inputs to that local runtime assembly. The runtime
artifact verifier checks generated schemas, CLI entrypoints, and dependency
boundaries without publishing or contacting the npm registry.
