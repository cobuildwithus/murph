# Upgrade workspace dependencies

Refresh direct registry dependencies across the pnpm workspace while preserving product behavior and reproducible installs.

## Version selection

- Next.js 16.5.0 and its matching lint, environment and platform compiler packages have an approved exact-version release-age exception. Other new releases must pass the usual 24-hour hold.
- Prisma stays on 7.9.1 across the CLI, adapter, client and schema tooling. pnpm rejected the 7.10.1 CLI for a trusted-publisher downgrade, and the registry shows the same provenance gap on 7.10.0.
- Linq 0.80.0 is the newest SDK whose webhook subscription type still includes the call events Murph accepts.
- Stripe stays on 22.6.2. Version 23 changes the API version and replaces the card-only request parameter on Checkout Sessions and Payment Intents. Persisted checkout reservations can retry the original request with the same idempotency key.
- The CLI keeps its patched Incur 0.5.1. Upstream 0.11.0 lacks the error-envelope and skill-hash APIs used by the CLI. Its changes conflict with the privacy patch in the parser, MCP, command dispatch and skill synchronization.
- The workspace uses TypeScript 7.0.2. The web app uses TypeScript 6.0.3 for Spectrum's supported peer range. The existing tsrs compiler pin remains necessary because the eligible beta failed declaration emit for shared Zod schemas.
- Cloudflare's renamed Vitest plugin supports Vitest 5. Wrangler's pinned Docker manifest includes both arm64 and amd64. Docker now selects the native platform without the old Wrangler patch.
- Web and Cloudflare use Undici 7.30.2 for Node 24 native fetch. An Undici 8 dispatcher rejects the native request handler before sending a request.
- Worker projects use Node compatibility. The Worker declarations otherwise override the Node typings for Buffer and process with untyped globals.

## Compatibility changes

- Next 16.5 forwards command-line heap flags to compiler forks. The build runner sets the parent budget at Node startup and supplies the worker budget before loading the Next CLI. A real subprocess test measures both heaps.
- Static and dynamic private health routes expose the handler signatures required by generated Next types. Development uses the existing repository instructions, with framework-generated upgrade reminders disabled.
- The Temporal client uses protobuf 8. The override protecting legacy protobuf consumers now applies only below the existing minimum.
- Vitest 5 uses explicit serial suite options and coordinates coverage workers through its built-in V8 reporter. CLI coverage uses source patterns relative to each supported test root. The published reports retain their existing text and LCOV formats.
- Better Auth uses opaque random verification IDs and the existing unique keyed lookup for concurrent issuance. Vitest live discovery collects runnable parameterized cases. The hosted-local preload uses an explicit Node compiler target.
- Babel 8 emits dedicated nodes for dynamic imports and enum bodies. The static-analysis checks and their tests follow those nodes.

## Verification

- Frozen workspace installation, dependency policy across 27 manifests, workspace typecheck, web lint, documentation drift and changed-source complexity checks passed.
- The production build generated 484 static pages. Checks loaded 489 route entries and 631 segment loaders, verified packaged assets and rendered five relocated Open Graph routes. The local development smoke check exercised the health endpoint.
- Focused suites covered Composio, Linq, Retell, Temporal, Codex turns, checkout retries, Cloudflare Worker startup, Junction notifications, interrupted inbox writes, CLI behavior and build tooling. The full inbox suite passed 209 tests with three skips and measured 90.21% statement coverage. Health Commons passed 144 tests. Scenario verification covered 194 scenarios.
- The final dependency audit reported six moderate vulnerabilities and zero high or critical vulnerabilities. Web lint emitted warnings, and Webpack reported a dynamic dependency in the audio decoder.
- This dependency refresh introduces no member-facing feature or workflow change.
Status: completed
Updated: 2026-12-02
Completed: 2026-12-02
