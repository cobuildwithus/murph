import "server-only";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { getPrisma } from "../prisma";
import { classifyClinicalSource, hasImportCapacity } from "./source-state";
import { lastRunActivity, lifecycleRunSelect } from "./run-lifecycle";
import { hasClinicalProcessorApprovals } from "./processor-registry";
import { clinicalLogoPath } from "./provider-logos";

export async function readCompanionSources(auth: HostedNativeMemberAuth) {
  // Removal stamps disconnectedAt. NULLS FIRST keeps all counted rows ahead of history.
  const prisma = getPrisma();
  const [apple, rows] = await Promise.all([
    prisma.appleClinicalEnrollment.findUnique({
      where: { memberId: auth.member.id }, include: { _count: { select: { charts: true } } },
    }),
    prisma.clinicalRecordConnection.findMany({
      where: { memberId: auth.member.id },
      orderBy: [{ disconnectedAt: { sort: "desc", nulls: "first" } }, { updatedAt: "desc" }, { id: "asc" }],
      take: 100,
      select: {
        id: true, providerDirectoryEntryId: true, displayName: true, status: true,
        requiresProcessorApprovals: true, refreshTokenEncrypted: true, connectedAt: true, lastCheckedAt: true, lastErrorCode: true,
        retrievalRuns: { orderBy: { generation: "desc" }, take: 1, select: lifecycleRunSelect },
      },
    }),
  ]);
  const canAdd = hasImportCapacity(rows.filter(row => row.status !== "disconnected").length);
  const approvalDependentSources = new Set(rows.filter(row =>
    row.requiresProcessorApprovals && ["active", "error"].includes(row.status)
    && (row.refreshTokenEncrypted || row.retrievalRuns.some(run => !run.completedAt)
      || row.lastErrorCode === "processor-admission-blocked")
  ).map(row => row.id));
  const hasDaily = rows.some(row => row.status !== "disconnected" && row.refreshTokenEncrypted);
  const [approved, queued, member] = await Promise.all([
    apple || approvalDependentSources.size ? hasClinicalProcessorApprovals(auth.member.id, prisma) : true,
    apple ? prisma.appleClinicalBatch.findFirst({ where: { memberId: auth.member.id, status: "queued",
      enrollmentId: apple.enrollmentId, expiresAt: { gt: new Date() } }, select: { batchId: true } }) : null,
    hasDaily ? prisma.hostedMember.findUniqueOrThrow({ where: { id: auth.member.id }, select: { clinicalRecordMessageMode: true } }) : null,
  ]);
  const missingApprovals = !approved;
  const sources = rows.map(row => {
    const run = row.retrievalRuns[0];
    const { unknownStatus, ...projection } = classifyClinicalSource(row.status, run, row.lastErrorCode, canAdd);
    if (unknownStatus) console.warn("Unknown clinical source status.");
    return {
      ...projection, id: row.id, providerId: row.providerDirectoryEntryId, name: row.displayName,
      reason: missingApprovals && approvalDependentSources.has(row.id) ? "processor_approval_required" as const : projection.reason,
      logoPath: clinicalLogoPath(row.providerDirectoryEntryId, row.displayName),
      connectedAt: row.connectedAt.toISOString(), lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
      lastActivityAt: projection.actions.includes("start_over") && run
        ? lastRunActivity(run).toISOString() : null,
      updates: row.status !== "disconnected" && row.refreshTokenEncrypted ? "daily" as const : "one_time" as const,
    };
  });
  const appleSources = apple ? [{
    id: apple.enrollmentId, providerId: "apple-health", name: "Apple Health", kind: "apple_health",
    chartCount: apple._count.charts, subtitle: `${apple._count.charts} ${apple._count.charts === 1 ? "chart" : "charts"}`,
    state: queued ? "getting_records" : apple.lastState,
    reason: missingApprovals ? "processor_approval_required" : null,
    lastImport: apple.lastAddedCount === null ? null : { addedCount: apple.lastAddedCount, labResultCount: null },
    actions: [], logoPath: null, connectedAt: apple.connectedAt.toISOString(),
    lastCheckedAt: apple.lastCheckedAt?.toISOString() ?? null, lastActivityAt: apple.lastActivityAt?.toISOString() ?? null,
    updates: "one_time",
  }] : [];
  const allSources = [...sources, ...appleSources];
  return { sources: allSources, canAdd, ...(member && { messageMode: member.clinicalRecordMessageMode }) };
}
