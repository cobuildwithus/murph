# Frontend

UI lives in `apps/web/`: one Next.js 16 App Router app on React 19 and
Tailwind v4. Home is the authenticated destination; Settings owns account
control and connection callbacks.

## Design Context

- `PRODUCT.md` is the strategy (users, brand, anti-references, principles);
  `DESIGN.md` is the visual system (tokens, type, components, do's and don'ts).
  Read both before UI work and never copy their values into other docs or code
  comments. The installed `impeccable` skill maintains them.
- The `/design` catalog (`?tab=brand`, `components`, `consent`) and the unlinked
  `/screenshots` studies run on the local dev server.

## Stack

- shadcn/ui on `@base-ui/react` (`apps/web/components.json`, style
  `base-nova`). Invoke the installed `shadcn` skill before shadcn work; base UI
  differs from what general shadcn knowledge assumes.
- Components: `src/components/ui/` (shadcn) and `src/components/`; imports use
  `@/*` from `apps/web`.
- Use shadcn token classes and the standard Tailwind scale. One-off arbitrary
  values are fine; add a token to `app/globals.css` only when it repeats and
  maps to a shadcn semantic token. Use `cva` only for real multi-variant
  components, with generic variant names.
- Icons: `lucide-react`; Lucide Animated only for icons that need motion.
- Oxlint rejects `@radix-ui/*` and `framer-motion`; use base UI and the View
  Transitions API.

## Rules

`agent-docs/operations/product-ux.md` owns the journey workflow and
`agent-docs/operations/completion-workflow.md` owns review and design-proof
gates.

- Preserve the page shell across loading, empty, unavailable and error states.
  Reuse sibling state patterns; shape skeletons like the content they replace.
- Put useful content first. Add copy only when it helps understanding or action;
  do not repeat headings, status, dates or controls.
- Reuse the component catalog before adding a near-duplicate. Every user-facing
  Web change needs a reviewer-openable state on the matching `/design` tab or
  `/screenshots/<category>`.
- Studies render real production components with synthetic props, no live data
  or requests, and inert controls; never remove catalog `inert` for auth proof.
  Use the actual page for journey proof. Noindex or unlinked routes are not
  security boundaries. Auth proofs use the homepage dialog and
  `/join/<synthetic-code>?preview=messaging-setup`; Settings proofs use
  `/test/better-auth-settings` (404 outside loopback development smoke mode).
- Inspect the states, accessibility and viewports where behavior can differ.
  Capture the evidence that proves the claim; there is no screenshot quota.
- Keep local personas synthetic and on real query paths. Never bundle member
  exports, private data or credentials into selectors or studies.

## Rendered Evidence and Publication

Prefer an existing `apps/web/e2e/*-design-proof.spec.ts`; otherwise copy that
pattern for one task-scoped spec run through `apps/web/playwright.config.ts`.
Block non-loopback requests, wait for fonts and two animation frames, and
capture the production surface, not a long full page. In a secondary worktree
set a unique `VIEWPORT_OVERFLOW_PORT` and `NEXT_DIST_DIR_SUFFIX`, and write to
`DESIGN_PROOF_OUTPUT_DIR=../../.artifacts/review-gpt/<task-slug>`. Delete a
one-off spec afterward unless it adds regression value.

Before any image or video leaves the machine, inspect each screenshot at native
resolution and replay each video with audio. Prefer synthetic fixtures, then crop
or redact names, handles, emails, phone numbers, member or provider identifiers,
real faces or avatars, health or conversation content, secrets and tokens,
sensitive URLs or query strings, local usernames or home paths, notifications and
unrelated chrome. Strip location and device metadata, export flattened images,
and keep file names, alt text and prose identifier-free. GitHub attachments are
public and durable: never upload an unsafe original to fix later. If redaction
would remove the proof or privacy is uncertain, do not upload; record the
blocker and use another proof surface.

Publish only the selected media with GitHub CLI 2.99.0+ via repeatable
`--attach` on `gh pr create`, `gh pr edit` or `gh pr comment`; append
`#<alt text>` to image paths (videos take none). Reopen the rendered PR or
comment and confirm the media, alt text, no private material and no leftover
local path. A nonzero exit can still mean partial upload; retry only missing
media.

## Owners

Update only the owner whose contract changed: `DESIGN.md` (tokens, patterns),
`PRODUCT.md` (brand), `agent-docs/PRODUCT_SENSE.md` (product meaning) or
`apps/web/README.md` (setup, runtime, Vercel previews).
