---
name: write-changelog
description: Write, backfill, or review Murph's public changelog. Use when a PR ships a member-visible feature, improvement, recovery, performance change, copy or UX change; when adding an entry under `apps/web/changelog/entries`; when adding changelog visuals; when auditing merged work for missing release notes; or when deciding and documenting why a PR is not changelog-worthy.
---

# Write Changelog

The changelog is shipped product: complete, backed by what shipped, useful to
members, and visual where a picture teaches.

## Decide

- **Updated**, in the same PR, when a member can experience a new capability
  or a meaningful improvement in behavior, reliability, recovery, performance,
  accessibility, copy or UX. Catch-up PRs are only for merged omissions.
- **Not applicable** when the diff is internal (tests, docs, process,
  telemetry, behavior-neutral refactors, or hardening with no safe public
  outcome). The reason must say why members cannot experience the change.

Record the decision in the PR body's `## Changelog` section (`Changelog:`
plus `Items:` or `Reason:`); `scripts/check-pr-changelog.mjs` enforces it.

## Find what shipped

Read `apps/web/changelog/README.md` (entry format, ordering, editions),
`agent-docs/product-marketing-context.md` for voice, and the spec that owns the
behavior; a PR title is not evidence. For a catch-up, list first-parent merges
after the newest accurate edition's last source PR and read each body, diff,
test and contract. Sort changes into member-visible, internal, duplicate or not
yet shipped, keeping every contributing PR number.

A claim is a fact only when shipped code and its contract prove it. Omit plans,
unmerged work, foundations with no usable behavior, internal metrics and
implementation detail. Trace three easily overstated claims to their
production owners:

- **Scheduled, asynchronous or detached work.** A tool in a private
  conversation is not automatically available to scheduled work, a group,
  another channel or a detached continuation. Confirm scope, channel,
  audience, destination and retry behavior.
- **Consent.** Each separately approvable scope stays a separate claim.
- **Feedback and support.** Say feedback was recorded or sent only when the
  owner guarantees the member sees that outcome; describe scrubbing as the
  bounded pattern scrub it is.

## Write the item

Group PRs that finish one member outcome into one item; keep unrelated changes
apart. Say what the member can now do or understand, where, and the boundary or
recovery that keeps the claim honest. `tryIt` only when one exact supported
route or prompt exercises the claim. Never add new items to the frozen legacy
editions in `apps/web/src/lib/changelog.ts`. Keep IDs, cursors, permalinks,
card paths and feeds stable.

Write in Murph's voice: plain verbs, specific nouns, no hype, jargon or em
dashes, and no "instant" or "seamless" unless measured.

## Keep it public-safe

The changelog is public. Private evidence, screenshots, transcripts, names,
handles, account identifiers, production data, secrets and distinctive member
scenarios stay out of copy, fixtures, visuals, tests and PR text. For privacy,
security, billing and reliability work, describe the safe outcome and its
boundary, not the exploit or architecture; with no safe outcome, the PR is not
applicable.

## Visuals

Give priority-5 features and interaction-heavy changes a compact visual when a
truthful one teaches better than prose. Build from
`apps/web/app/changelog/visuals.tsx` primitives with synthetic content, at
mobile and desktop widths. Facts in a visual come from the product (canonical
data, components or an assertion against the owner); if that is not simple,
drop the visual. Never show a state the product does not deliver to that
audience and channel. Register it in `VISUALS` and update
`/screenshots/ops#changelog-archive`.

## Proof

The loader and archive tests already enforce file agreement, fields, IDs,
ordering and windows. Add focused coverage only for claim-critical boundaries,
`tryIt`, the visual and any feed, card, API, cursor or permalink change. Render
the study and latest archive at desktop and mobile; the completion workflow
owns the rest.
