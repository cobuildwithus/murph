import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { migrationPage, migrationRequest, migrationStatus, type MigrationRequest } from "../src/lib/hosted-ops/hosted-crypto-migration-contract";
import { hostedAuthCookieName } from "../src/lib/better-auth/transport";

const ORIGIN = "https://www.withmurph.ai";
const ENDPOINT = `${ORIGIN}/api/ops/hosted-crypto-migration`;
const STATUS_RESPONSE_LIMIT = 64 * 1024;
const PAGE_RESPONSE_LIMIT = 4096;
const STATUS_TIMEOUT_MS = 30_000;
const MUTATION_TIMEOUT_MS = 315_000;
const HELP = `Usage: scripts/ops-hosted-crypto-migration [--status]
       scripts/ops-hosted-crypto-migration OPERATION [--limit N] [--after-id ID] [--drain [--max-pages N]]

  --status                    Read cutover readiness (default)
  --resign-authority          Re-sign readable envelopes with the active authority
  --rotate-active-recipients  Rotate active ingress and runtime roots with stale recipients
  --rewrap-kms-readable       Re-wrap readable control/device and decrypt-only ingress roots
  --rewrap-decrypt-only-runtime  Re-wrap eligible historical runtime roots through the Worker
  --limit N                   Scan 1..50 envelopes per request (default 25)
  --after-id ID               Resume after this envelope cursor
  --drain                     Print one JSON result per page until nextAfterId is null
  --max-pages N               Stop the drain after 1..1000 pages (default 200)
  --help                      Show this help

Run --resign-authority → --rotate-active-recipients → --rewrap-kms-readable → --rewrap-decrypt-only-runtime.
Uses the existing authenticated Ops browser session (scripts/ops-feedback login).
Database and KMS access run in Vercel Production with zero local production secrets.
`;

function integerFlag(raw: string | undefined, fallback: number, max: number) {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isInteger(value) || value < 1 || value > max) throw new Error("Invalid numeric flag.");
  return value;
}

export function parseMigrationCommand(args: string[]) {
  const { values } = parseArgs({ args, strict: true, options: {
    status: { type: "boolean" }, "resign-authority": { type: "boolean" }, "rotate-active-recipients": { type: "boolean" },
    "rewrap-kms-readable": { type: "boolean" }, "rewrap-decrypt-only-runtime": { type: "boolean" }, limit: { type: "string" }, "after-id": { type: "string" },
    drain: { type: "boolean" }, "max-pages": { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) return null;
  const operations: MigrationRequest["operation"][] = [];
  if (values["resign-authority"]) operations.push("resign-authority-batch");
  if (values["rotate-active-recipients"]) operations.push("rotate-active-recipient-batch");
  if (values["rewrap-kms-readable"]) operations.push("rewrap-kms-readable-batch");
  if (values["rewrap-decrypt-only-runtime"]) operations.push("rewrap-decrypt-only-runtime-batch");
  if (operations.length > 1 || (operations.length && values.status)) throw new Error("Choose one operation.");
  if (!operations.length) {
    if (values.limit !== undefined || values["after-id"] !== undefined || values.drain || values["max-pages"] !== undefined) {
      throw new Error("Pagination flags require a migration operation.");
    }
    return { status: true } as const;
  }
  if (!values.drain && values["max-pages"] !== undefined) throw new Error("--max-pages requires --drain.");
  const request = migrationRequest.parse({
    operation: operations[0], limit: integerFlag(values.limit, 25, 50), afterId: values["after-id"],
  });
  return { status: false, request, maxPages: values.drain ? integerFlag(values["max-pages"], 200, 1000) : 1 } as const;
}

async function fetchPage(cookie: string, body?: MigrationRequest): Promise<unknown> {
  const controller = new AbortController();
  const limit = body ? PAGE_RESPONSE_LIMIT : STATUS_RESPONSE_LIMIT;
  try {
    const response = await fetch(ENDPOINT, {
      method: body ? "POST" : "GET",
      headers: { Origin: ORIGIN, Accept: "application/json", Cookie: cookie, ...(body && { "Content-Type": "application/json" }) },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.any([AbortSignal.timeout(body ? MUTATION_TIMEOUT_MS : STATUS_TIMEOUT_MS), controller.signal]),
    });
    if (!response.ok || !response.body) throw new Error("Ops request rejected.");
    if (Number(response.headers.get("content-length")) > limit) throw new Error("Ops response too large.");

    const reader = response.body.getReader();
    const bytes = Buffer.alloc(limit);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > limit) throw new Error("Ops response too large.");
      bytes.set(value, length);
      length += value.byteLength;
    }
    return JSON.parse(bytes.toString("utf8", 0, length));
  } finally {
    controller.abort();
  }
}

export async function* executeMigrationCommand(
  cookie: string,
  command: NonNullable<ReturnType<typeof parseMigrationCommand>>,
) {
  if (command.status) {
    yield migrationStatus.parse(await fetchPage(cookie));
    return;
  }
  let { afterId } = command.request;
  const seen = new Set([afterId]);
  for (let page = 0; page < command.maxPages; page++) {
    const result = migrationPage.parse(await fetchPage(cookie, { ...command.request, afterId }));
    if (result.operation !== command.request.operation || (result.nextAfterId !== null && seen.has(result.nextAfterId))) {
      throw new Error("Unexpected Ops migration response.");
    }
    yield result;
    if (result.nextAfterId === null) return;
    afterId = result.nextAfterId;
    seen.add(afterId);
  }
}

async function readSessionCookie() {
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  const { chromium } = await import("@playwright/test");
  const { prepareFeedbackProfile } = await import("./ops-feedback");
  const directory = join(homedir(), ".local", "state", "murph", "ops-feedback-browser");
  await prepareFeedbackProfile(directory);
  const context = await chromium.launchPersistentContext(directory, { headless: true, acceptDownloads: false });
  try {
    const name = hostedAuthCookieName(true);
    const cookie = (await context.cookies([ORIGIN])).find(entry => entry.name === name);
    if (!cookie) throw new Error("Ops session unavailable.");
    return `${name}=${cookie.value}`;
  } finally {
    await context.close();
  }
}

export async function runMigrationCli(args: string[]) {
  const command = parseMigrationCommand(args);
  if (!command) { process.stdout.write(HELP); return; }
  const cookie = await readSessionCookie();
  for await (const result of executeMigrationCommand(cookie, command)) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMigrationCli(process.argv.slice(2)).catch(() => {
    process.stderr.write("Ops crypto migration failed. Check --help and the Ops session. Use --status to inspect progress.\n");
    process.exitCode = 1;
  });
}
