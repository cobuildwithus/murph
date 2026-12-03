# Browser vault session key migration

Status: completed
Created: 2026-12-03
Updated: 2026-12-03

## Scope

Retire the unused public session endpoint, retain deferred refresh, and use ephemeral ML-KEM-768 recipients for Worker-to-Node vault reads. Preserve the Settings export transport for browsers lacking native support, including clients that need a single replica payload.

## Outcome

Deploy the dual-accept Worker first so old Web readers can continue sending unmarked P-256 (v1) requests. Then deploy Web, whose server readers use ML-KEM-768 (v2) immediately. Settings prefers v2 and falls back to v1 when the browser lacks native support, for both bucketed and monolithic exports. The control client validates the returned envelope before Settings consumes approval. PR 9 retires non-export v1 acceptance after all old Web readers drain.

The focused runtime, control-client, Worker route and Web suites passed, including authenticated-context tampering, shared-secret cleanup, fallback and deferred refresh. A socketless native workerd test delivered a v2 key to Node 24. Both directions of v1 interoperability passed against the pre-migration implementation. Package and app typechecks and the complexity check passed.

Local socket restrictions prevented the Vitest Worker pool from starting, one ancillary Web HTTP adapter test from listening, and five CLI timing tests from binding UDP. The app typecheck preparation and complexity scripts ran with the Node tsx loader to avoid its CLI listener.
Completed: 2026-12-03
