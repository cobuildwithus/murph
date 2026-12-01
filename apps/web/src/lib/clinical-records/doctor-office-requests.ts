import "server-only";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { ClinicalDoctorOfficeRequest } from "@prisma/client";
import * as z from "@murphai/contracts/zod-runtime";
import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { hostedAuthRateLimitStorage } from "../better-auth/rate-limit";
import { isPublicConnectionAddress } from "../custom-connections/guarded-fetch";
import { readJsonObject } from "../http";
import { readHostedOperationalAlertEmailConfig } from "../hosted-onboarding/operational-alert-email-config";
import { sendHostedResendPlainTextEmail } from "../hosted-onboarding/resend-plain-text-email";
import { getPrisma } from "../prisma";
import type { ClinicalDoctorOfficeRequestResponseContract } from "./client-contracts";
import { clinicalDoctorOfficeKey } from "./doctor-office-key";
import { clinicalRecordsError } from "./errors";

const MAX_BODY_BYTES = 4096;
const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const optionalText = (max: number) => text(max).nullable().optional().transform(value => value ?? null);
const requestSchema = z.object({
  doctorDisplayName: text(160), npi: z.string().regex(/^\d{10}$/u).nullable().optional().transform(value => value ?? null),
  practiceName: optionalText(160), city: optionalText(120), state: optionalText(80), postalCode: optionalText(20),
  websiteUrl: optionalText(2048), matchSource: z.enum(["cms", "web_lookup", "manual"]),
}).strict();
export type DoctorOfficeRequestInput = z.infer<typeof requestSchema>;

function validateWebsiteUrl(value: string | null): string | null {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { throw new RequestInputError("Invalid office website URL."); }
  const host = url.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  const privateHost = isIP(host) ? !isPublicConnectionAddress(host)
    : !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/iu.test(host)
      || /(?:^|\.)(?:localhost|local|internal|home|lan)$/iu.test(host);
  if (url.protocol !== "https:" || url.username || url.password || privateHost || url.port && url.port !== "443") {
    throw new RequestInputError("Office website must be a public HTTPS URL.");
  }
  return url.href;
}

export async function readDoctorOfficeRequestInput(request: Request): Promise<DoctorOfficeRequestInput> {
  const parsed = requestSchema.safeParse(await readJsonObject(request, { limitBytes: MAX_BODY_BYTES }));
  if (!parsed.success) throw new RequestInputError("Invalid doctor office request.");
  return { ...parsed.data, websiteUrl: validateWebsiteUrl(parsed.data.websiteUrl) };
}

export async function doctorOfficeRequestGet(): Promise<Response> {
  return Response.json({ error: { code: "METHOD_NOT_ALLOWED", message: "Office requests only allow POST." } }, {
    headers: { Allow: "POST", "Cache-Control": "no-store" }, status: 405,
  });
}

function receipt(record: Pick<ClinicalDoctorOfficeRequest, "id" | "createdAt">, alreadyRequested: boolean): ClinicalDoctorOfficeRequestResponseContract {
  return { ok: true, requestId: record.id, alreadyRequested, requestedAt: record.createdAt.toISOString() };
}

export async function requestClinicalDoctorOffice(input: DoctorOfficeRequestInput, memberId: string): Promise<ClinicalDoctorOfficeRequestResponseContract> {
  const prisma = getPrisma();
  const officeKey = clinicalDoctorOfficeKey(input);
  const where = { memberId_officeKey: { memberId, officeKey } };
  const existing = await prisma.clinicalDoctorOfficeRequest.findUnique({ where });
  if (existing) return receipt(existing, true);
  const budget = await hostedAuthRateLimitStorage(prisma).consume(`clinical-office-request:day:${memberId}`, { max: 15, window: 86_400 });
  if (!budget.allowed) throw clinicalRecordsError({ code: "CLINICAL_OFFICE_REQUEST_RATE_LIMITED", httpStatus: 429,
    message: "You've requested several offices today. Try again tomorrow.", retryable: true });
  let record: ClinicalDoctorOfficeRequest;
  try {
    record = await prisma.clinicalDoctorOfficeRequest.create({ data: { ...input, id: `cor_${randomUUID()}`, memberId, officeKey } });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      const winner = await prisma.clinicalDoctorOfficeRequest.findUnique({ where });
      if (winner) return receipt(winner, true);
    }
    throw error;
  }
  // The durable request owns success. No transaction is held during the optional email.
  await alertOfficeRequest(record);
  return receipt(record, false);
}

async function alertOfficeRequest(record: ClinicalDoctorOfficeRequest): Promise<void> {
  try {
    const env = process.env;
    const config = readHostedOperationalAlertEmailConfig(env, env.HOSTED_CLINICAL_OFFICE_REQUEST_ALERT_EMAILS?.trim()
      ? "HOSTED_CLINICAL_OFFICE_REQUEST_ALERT_EMAILS" : "HOSTED_LINQ_ALERT_EMAILS");
    if (!config) {
      console.warn("Clinical office request alert email is not configured.");
      return;
    }
    await sendHostedResendPlainTextEmail({
      config: config.resend, to: config.recipients,
      idempotencyKey: `murph/clinical-office-request/${record.id}`,
      subject: "Murph clinical office request",
      text: formatOfficeRequestAlert(record),
    });
    await getPrisma().clinicalDoctorOfficeRequest.update({ where: { id: record.id }, data: { alertSentAt: new Date() } });
  } catch {
    // Provider errors may contain private fields or credentials; never log the error.
    console.warn("Clinical office request alert delivery or receipt update failed.");
  }
}

function formatOfficeRequestAlert(record: ClinicalDoctorOfficeRequest): string {
  return ["A member requested support for a clinical office.", "",
    `Member ID: ${record.memberId}`, `Doctor: ${record.doctorDisplayName}`, `NPI: ${record.npi ?? "(none)"}`,
    `Practice: ${record.practiceName ?? "(none)"}`, `City: ${record.city ?? "(none)"}`, `State: ${record.state ?? "(none)"}`,
    `Postal code: ${record.postalCode ?? "(none)"}`, `Website: ${record.websiteUrl ?? "(none)"}`,
    `Match source: ${record.matchSource}`, `Request ID: ${record.id}`, `Requested at: ${record.createdAt.toISOString()}`,
  ].join("\n");
}
