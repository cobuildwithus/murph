# Structured medical summary and print layout

Status: completed

The CLI and companion share a bounded generation 24 summary. Clinical rows have separate label and detail cells. Conditions add a status group. Lab rows retain the result, unit, range, reported flag, date and pending state. A critical result with no recorded direction stays highlighted with an empty flag cell. Only explicitly in-range results count toward the in-range footnote.

Visually compared both pages of a fully synthetic US Letter export with the approved design. The first page ends with lab results and the second starts with vitals. Checked the embedded fonts, extracted text, repeated headers, long-row pagination, conflicting conditions and source attribution. Verified empty and populated exports, consent and freshness responses, and labs-shard isolation. The existing changelog covers this unreleased export.
Updated: 2026-12-06
Completed: 2026-12-06
