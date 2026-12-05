import "server-only";
import { Prisma, type GameProfile } from "@prisma/client";
import { toLocalDayKey } from "@murphai/contracts";
import { getPrisma } from "../../prisma";
import { runWithHostedDomainRootUnwrapCache } from "../../hosted-crypto/domain-root-unwrap-cache";
import { labelTarget, openGameTexts } from "../crypto";
import { departedLabels } from "../row";
import { gameMediaUrl } from "../views";
import { gameHttpError } from "../http/errors";
import { gamePartnersSql } from "../partners";
import { progressReads } from "./read-timing";
import type { FriendSeries } from "./friends";

type Db = Pick<Prisma.TransactionClient, "$queryRaw" | "gamePlayer">;
type Profile = Pick<GameProfile, "memberId" | "firstNameEncrypted" | "photoKey" | "createdAt" | "timeZone">;

function visiblePartners(memberId: string) {
  return Prisma.sql`SELECT m.id FROM hosted_member m
    WHERE m.suspended_at IS NULL AND m.id <> ${memberId} AND m.id IN (${gamePartnersSql(memberId)})
      AND NOT EXISTS (SELECT 1 FROM game_block b WHERE b.blocker_member_id = ${memberId} AND b.blocked_member_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM game_block b WHERE b.blocker_member_id = m.id AND b.blocked_member_id = ${memberId})`;
}

async function latestDeparture(memberId: string, db: Db) {
  const latest = await db.gamePlayer.findFirst({
    where: { memberId: null, leftAt: { not: null }, departedLabel: { array_contains: [{ ownerMemberId: memberId }] },
      game: { events: { none: { type: "cancelled" } }, players: { some: { memberId, joinedAt: { not: null }, leftAt: null } } },
      OR: [{ game: { status: { in: ["live", "settled"] } } }, { game: { status: "void" }, joinedAt: { not: null } }] },
    orderBy: [{ leftAt: "desc" }, { gameId: "asc" }, { seat: "asc" }],
    select: { leftAt: true, departedLabel: true },
  });
  const label = departedLabels(latest?.departedLabel ?? null).find(label => label.ownerMemberId === memberId);
  return latest?.leftAt && label ? { on: latest.leftAt, nameEncrypted: label.nameEncrypted } : null;
}

export async function friendCohortIds(memberId: string, db: Db) {
  const [partners, departure] = await progressReads(
    db.$queryRaw<{ id: string }[]>(visiblePartners(memberId)), latestDeparture(memberId, db),
  );
  return { ids: [memberId, ...partners.map(partner => partner.id)], departure };
}

export async function readFriendCohort(memberId: string, selected?: string) {
  const db = getPrisma();
  const [profiles, departure] = await progressReads(
    db.$queryRaw<Profile[]>(Prisma.sql`
      SELECT member_id AS "memberId", first_name_encrypted AS "firstNameEncrypted", photo_key AS "photoKey",
        created_at AS "createdAt", time_zone AS "timeZone" FROM game_profile
      WHERE member_id IN (SELECT ${memberId} UNION ALL ${visiblePartners(memberId)})
        ${selected ? Prisma.sql`AND member_id IN (${memberId}, ${selected})` : Prisma.empty}
      ORDER BY member_id`),
    latestDeparture(memberId, db),
  );
  const ownProfile = profiles.find(profile => profile.memberId === memberId);
  if (!ownProfile) throw gameHttpError("PROFILE_REQUIRED", 409, "Add your first name and time zone first.");
  const names = await runWithHostedDomainRootUnwrapCache(() => openGameTexts([
    ...profiles.map(profile => ({ table: "game_profile" as const,
      field: "first_name", rowId: profile.memberId, memberId: profile.memberId, value: profile.firstNameEncrypted })),
    ...departure ? [{ ...labelTarget(memberId, "name"), value: departure.nameEncrypted }] : [],
  ]));
  const people: FriendSeries[] = profiles.map((profile, index) => ({
    memberId: profile.memberId, firstName: names[index]!, avatarUrl: profile.photoKey ? gameMediaUrl(profile.photoKey) : null,
    me: profile.memberId === memberId, joinedOn: toLocalDayKey(profile.createdAt, profile.timeZone), daily: null,
  }));
  return { people, departure,
    timeZone: ownProfile.timeZone,
    departureNotice: departure
      ? `${names[profiles.length] ?? "A friend"} left Murph on ${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: ownProfile.timeZone }).format(departure.on)}. Your games with them still count in your totals.` : null };
}
