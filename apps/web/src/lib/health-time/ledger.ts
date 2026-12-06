import "server-only";
import { addDaysToIsoDate } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import type { HealthTimeEntry, Prisma } from "@prisma/client";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { sealHealthTexts } from "../health-wins/crypto";
import { assertHealthEnabled } from "../health-wins/flag";
import { mondayOf } from "../health-you/commitments/catalog";
import { day, dbDate } from "../health-you/commitments/sealed";
import { healthTimeLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import { lockHostedMemberRow } from "../hosted-onboarding/shared";
import { getPrisma } from "../prisma";
import { receiptBinding, receiptSchema, type TimeReceipt } from "./receipt";

export type TimeProposal =
  | (Omit<Extract<TimeReceipt, { kind: "occurrence" }>, "weekStart"> & { day: string })
  | (Omit<Extract<TimeReceipt, { kind: "workout_alias" }>, "weekStart"> & { day: string })
  | Exclude<TimeReceipt, { kind: "occurrence" | "workout_alias" }>;

function datedReceipt(proposal: TimeProposal) {
  if ("day" in proposal) {
    const { day: sourceDay, ...fact } = proposal;
    const date = z.iso.date().parse(sourceDay);
    return { date, receipt: receiptSchema.parse({ ...fact, weekStart: mondayOf(date) }) };
  }
  const receipt = receiptSchema.parse(proposal);
  return { date: addDaysToIsoDate(receipt.weekStart, receipt.kind === "week_seal" ? 6 : 0), receipt };
}

type Identity = Parameters<typeof healthTimeLookupKeys>[1];
export const workoutIdentity = (id: string) => ["occurrence", "workout/" + id, "occurrence"] as const;
export const revisedWorkoutIdentity = (id: string, interval: readonly number[]) => ["occurrence","workout-span/" + id,interval.join("/")] as const;
type Prepared = Pick<HealthTimeEntry, "kind" | "lookup" | "receiptEncrypted"> & {
  identity: Identity; date: string; weekStart: string;
};

async function assertTimeWriteAuthority(memberId: string, prisma: Prisma.TransactionClient) {
  assertHealthEnabled();
  await assertBrowserVaultMemberAuthority({ memberId, prisma });
}

/** Seal one ordered batch before starting its source transaction. Zero is the sequence of an empty ledger. */
export async function prepareTimeEntries(memberId: string, expectedSequence: number, proposals: readonly TimeProposal[],
  guard?: (tx: Prisma.TransactionClient) => Promise<boolean>, signal?: AbortSignal) {
  if (!Number.isSafeInteger(expectedSequence) || expectedSequence < 0 || !proposals.length) throw new Error("Invalid time batch.");
  await assertTimeWriteAuthority(memberId, getPrisma());
  const rows = proposals.map(proposal => {
    const { date, receipt } = datedReceipt(proposal);
    const fact = receipt.kind === "occurrence" && receipt.sourceKind === "workout" && receipt.settlement.state.fact;
    const timedWorkout = fact && typeof fact === "object" && !Array.isArray(fact) && Array.isArray(fact.interval);
    let identity: Identity;
    if (receipt.kind === "workout_alias") identity = receipt.revised ? revisedWorkoutIdentity(receipt.copyId,receipt.interval) : workoutIdentity(receipt.copyId);
    else if (receipt.kind !== "occurrence") identity = [receipt.kind, receipt.weekStart];
    else if (timedWorkout) identity = workoutIdentity(receipt.sourceId);
    else identity = [receipt.kind, receipt.class, date];
    const { current: lookup } = healthTimeLookupKeys(memberId, identity);
    const weekStart = receipt.kind === "workout_alias" && receipt.ownerDay ? mondayOf(receipt.ownerDay) : receipt.weekStart;
    return { identity, lookup, date, weekStart, kind: receipt.kind, receipt };
  });
  if (new Set(rows.map(row => row.lookup)).size !== rows.length) throw new Error("Duplicate identity in time batch.");
  const sealed = await sealHealthTexts(rows.map(row => ({
    ...receiptBinding(memberId, row.lookup, row.date, row.kind), value: JSON.stringify(row.receipt),
  })), signal);
  const batch = rows.map(({ receipt: _receipt, ...row }, i) => ({ ...row, receiptEncrypted: sealed[i] }));
  return admitTimeEntries.bind(null, memberId, expectedSequence, batch, guard, signal);
}

function checkWeekOrder(batch: readonly Prepared[], markers: Pick<HealthTimeEntry, "kind" | "day">[]) {
  const weeks = new Map<string, "open" | "closed">();
  for (const marker of markers) weeks.set(mondayOf(day(marker.day)), marker.kind === "week_pin" ? "open" : "closed");
  for (const row of batch) {
    if (row.kind === "week_pin") {
      if (weeks.has(row.weekStart)) throw new Error("Time week already pinned.");
      weeks.set(row.weekStart, "open");
    } else {
      if (row.kind === "workout_alias" && weeks.has(row.weekStart)) continue;
      if (weeks.get(row.weekStart) !== "open") throw new Error("Time week must be pinned and open.");
      if (row.kind === "week_seal") weeks.set(row.weekStart, "closed");
    }
  }
}

async function admitTimeEntries(memberId: string, expectedSequence: number, batch: readonly Prepared[],
  guard: ((tx: Prisma.TransactionClient) => Promise<boolean>) | undefined, signal: AbortSignal | undefined,
  tx: Prisma.TransactionClient & { $connect?: never }) {
  // game/service.ts commandTransaction documents owner before game. Callers touching both must acquire in that order.
  await lockHostedMemberRow(tx, memberId, { noKeyUpdate: true });
  // The member lock fences withdrawal. Each authority query needs a snapshot taken after that lock.
  const [settings] = await tx.$queryRaw<{ transaction_isolation: string }[]>`SHOW transaction_isolation`;
  if (settings?.transaction_isolation !== "read committed") throw new Error("Time admission requires ReadCommitted.");
  await assertTimeWriteAuthority(memberId, tx);

  const keys = batch.map(row => healthTimeLookupKeys(memberId, row.identity));
  const saved = await tx.healthTimeEntry.findMany({ where: { memberId, lookup: { in: keys.flatMap(key => key.candidates) } } });
  const byLookup = new Map(saved.map(row => [row.lookup, row]));
  const existing = keys.map(key => key.candidates.map(candidate => byLookup.get(candidate)).find(row => row !== undefined));
  const latest = await tx.healthTimeEntry.findFirst({ where: { memberId }, orderBy: { sequence: "desc" }, select: { sequence: true } });
  const lastSequence = latest?.sequence ?? 0;
  const missing = batch.filter((_, i) => !existing[i]);
  if (missing.length && lastSequence !== expectedSequence) return { status: "retry", lastSequence } as const;
  if (missing.length) {
    // The new rows will be appended in order. Every replayed row must precede them in ledger order.
    const prefix = existing.slice(0, batch.length - missing.length);
    if (prefix.some((row, i) => !row || row.sequence <= (prefix[i - 1]?.sequence ?? 0))) {
      throw new Error("Existing time entries must form an ascending prefix.");
    }
    if (batch.some((row, i) => !existing[i] && keys[i].current !== row.lookup)) throw new Error("Prepare time entries again after key rotation.");
    if (guard && !await guard(tx)) return { status: "retry", lastSequence } as const;
    const weeks = [...new Set(missing.map(row => row.weekStart))];
    const markers = await tx.healthTimeEntry.findMany({
      where: { memberId, kind: { in: ["week_pin", "week_seal"] },
        day: { in: weeks.flatMap(week => [dbDate(week), dbDate(addDaysToIsoDate(week, 6))]) } },
      select: { day: true, kind: true }, orderBy: { sequence: "asc" },
    });
    const pins = missing.filter(row => row.kind === "week_pin");
    if (pins.length) {
      const first = await tx.healthTimeEntry.findFirst({ where: { memberId, kind: "week_pin" },
        orderBy: { sequence: "asc" }, select: { day: true } });
      const floor = first ? day(first.day) : pins[0].weekStart;
      if (pins.some(row => row.weekStart < floor)) return { status: "retry", lastSequence } as const;
    }
    checkWeekOrder(missing, markers);
    signal?.throwIfAborted();
    // One SQL insert. Any unexpected uniqueness violation aborts the entire batch.
    const inserted = await tx.healthTimeEntry.createManyAndReturn({ data: missing.map((row, index) => ({
      memberId, lookup: row.lookup, kind: row.kind, day: dbDate(row.date),
      receiptEncrypted: row.receiptEncrypted, sequence: lastSequence + index + 1,
    })) });
    signal?.throwIfAborted();
    for (const row of inserted) byLookup.set(row.lookup, row);
  }
  return { status: "admitted", lastSequence: lastSequence + missing.length,
    entries: batch.map((row, i) => ({ inserted: !existing[i], receipt: existing[i] ?? byLookup.get(row.lookup)! })),
  } as const;
}
