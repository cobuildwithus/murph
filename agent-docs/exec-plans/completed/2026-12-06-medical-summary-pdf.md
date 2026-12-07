# Member medical summary PDF

Status: completed

The companion route and the delivery CLI use the same clinical summary and PDF layout in query. Query already owns canonical record visibility and the reporting lab’s rows. Generation 24 publishes bounded, readable sections in the encrypted labs shard. Name and exact date of birth accompany a populated summary. The core shard keeps its existing demographics contract.

The summary uses source statuses, dates, flags and ranges. Matching condition labels merge. Conflicting statuses stay unresolved. Orders and dispenses identify their source, and a missing clinical date stays missing. Section limits are visible in the document. PDFKit runs in Node on both paths with the existing licensed DM Sans and Fraunces fonts.

## Verification

- Synthetic records cover the ten sections, conflicting statuses, flags that disagree with numeric ranges, Unicode, empty records and a 500-visit history. The full-vault and encrypted-shard projections agree, and repeated renders produce identical bytes.
- The companion checks the bearer member and health-data consent before loading and before returning the file. Tests cover member substitution, revoked authority, stale publications, empty records, caching and redacted errors.
- Product journeys are Ready on the local subscription with ambient configuration. The Telegram journey ran the built CLI and created one approval-gated PDF intent. Email offered iMessage or Telegram without creating a file. Both used synthetic records and local delivery ports.
- The two-page print sample embeds both fonts. A separate legacy-profile vault produced identical 8,455-byte PDFs through the packaged CLI and the companion renderer. Production Web route loading and packaged runner startup budgets were checked locally.

## Rollout

Release the generation 24 reader and publisher before exposing the app action. Older publications request refresh and return a retryable response. Confirm a refreshed populated vault returns an inline PDF and an empty vault returns the documented empty state.
Updated: 2026-12-06
Completed: 2026-12-06
