# Remove unreachable code and consolidate integration coverage

Status: completed

## Goal

Remove at least 10,150 additional net lines of implementation and tests and reduce summed function complexity by at least 735. Measure both against b8f7a034b3. Use the repository's default cyclomatic analysis and exclude documentation and generated artifacts from the line target.

## Scope

Trace private workspace entry points, framework conventions, public exports, dynamic callers, deployment compatibility and test harnesses. Remove abandoned paths and consolidate proof at the highest entry point that exercises the invariant. Keep focused tests for distinct boundary cases.

## Verification

Run affected suites and typechecks, exercise integrated behavior, and inspect the diff and complexity guard. Commit independently reviewable batches and record the final measurements.


## Results

Removed 12,445 net implementation and test lines. The cyclomatic guard measured summed complexity of 22,829 before and 21,691 after on the changed source files, a reduction of 1,138. The workspace typecheck and diff checks passed.

Focused suites covered public CLI discovery, vault registry and import operations, assistant routing and experiment installation, web authentication and game commands, and runtime and webhook helpers. PostgreSQL tests exercised billing locks, credit resets, mailbox checkpoint races and runtime progress. Differential checks compared the diagnostic event parser, timestamp validation, UI routes and charts, CLI schemas, registry output and webhook wire requests. The full hosted Docker journeys and opt-in deployed-version game checks were outside local verification.
Updated: 2026-12-02
Completed: 2026-12-02
