import "server-only";

import { after } from "next/server";
import {
  resolveConfiguredDeviceSyncProviderManifest,
  resolveDeviceConnectSourceById,
} from "@murphai/device-syncd/config";
import { sha256Hex } from "../primitives";
import { writeHostedRuntimeLogs } from "../hosted-runtime-log/write";
import type { HostedDeviceSyncCallbackProofError } from "./browser-callback-proof";

import { readHostedOperationalAlertEmailConfig } from "../hosted-onboarding/operational-alert-email-config";
import { sendHostedResendPlainTextEmail } from "../hosted-onboarding/resend-plain-text-email";

const HOSTED_DEVICE_CONNECT_FAILURE_ALERT_RECIPIENTS_ENV =
  "HOSTED_PRODUCT_FEEDBACK_DIGEST_EMAILS";

// Only application-owned callback codes can leave the service in diagnostics.
const CALLBACK_DIAGNOSTIC_CODES = new Set([
  "CONNECTION_ALREADY_DISCONNECTED",
  "CONNECTION_CALLBACK_NOT_SUPPORTED",
  "CONNECTION_CALLBACK_URL_REQUIRED",
  "CONNECTION_CREDENTIAL_AMBIGUOUS",
  "CONNECTION_CREDENTIAL_MISSING",
  "CONNECTION_CREDENTIAL_POLICY_MISMATCH",
  "CONNECTION_SEEDED_ACCOUNT_CHANGED",
  "CONNECTION_SEEDED_ACCOUNT_MISMATCH",
  "CONNECTION_SETUP_CLEANUP_FAILED",
  "CONNECTION_SOURCE_ADMISSION_NOT_COMMITTED",
  "CONNECTION_SOURCE_START_STALE",
  "DEVICE_SYNC_JOB_PAYLOAD_INVALID",
  "JUNCTION_API_REQUEST_FAILED",
  "JUNCTION_LINK_FAILED",
  "JUNCTION_LINK_USER_MISMATCH",
  "JUNCTION_LINK_USER_MISSING",
  "JUNCTION_REQUIRED_SOURCE_NOT_ACTIVE",
  "JUNCTION_USER_ID_MISSING",
  "OAUTH_CALLBACK_RECOVERY_REQUIRED",
  "OAUTH_CALLBACK_REJECTED",
  "OAUTH_CODE_MISSING",
  "OAUTH_PROVIDER_MISMATCH",
  "OAUTH_SETUP_CLEANUP_FAILED",
  "OAUTH_STATE_INVALID",
  "OAUTH_STATE_MISSING",
  "OAUTH_STATE_OWNER_MISMATCH",
  "OAUTH_STATE_REPLAYED",
  "PROVIDER_CONFIG_KEY_MISMATCH",
  "PROVIDER_NOT_REGISTERED",
  "UNEXPECTED_CALLBACK_ERROR",
]);

export function deviceCallbackDiagnosticFields(provider: string | null, code: string) {
  return {
    provider: resolveConfiguredDeviceSyncProviderManifest(provider ?? "")?.provider ?? "unknown",
    errorCode: CALLBACK_DIAGNOSTIC_CODES.has(code) ? code : "CALLBACK_FAILED",
  };
}

// Replays and unverified browser returns are not connection-failure evidence.
// Proof rejections have their own bounded runtime diagnostics.
const HOSTED_DEVICE_CONNECT_FAILURE_ALERT_IGNORED_CODES = new Set([
  "OAUTH_STATE_REPLAYED",
  "CALLBACK_PROOF_INVALID",
]);

export type HostedDeviceConnectFailureAlertOutcome =
  | "ignored_code"
  | "not_configured"
  | "sent";

export async function sendHostedDeviceConnectFailureAlert(input: {
  connectSourceId?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  errorCode: string;
  httpStatus?: number | null;
  memberId?: string | null;
  now?: Date;
  provider: string | null;
  sendEmail?: typeof sendHostedResendPlainTextEmail;
  signal?: AbortSignal;
}): Promise<HostedDeviceConnectFailureAlertOutcome> {
  if (HOSTED_DEVICE_CONNECT_FAILURE_ALERT_IGNORED_CODES.has(input.errorCode)) {
    return "ignored_code";
  }

  const emailConfig = readHostedOperationalAlertEmailConfig(
    input.env ?? process.env,
    HOSTED_DEVICE_CONNECT_FAILURE_ALERT_RECIPIENTS_ENV,
  );
  if (!emailConfig) {
    return "not_configured";
  }

  const now = input.now ?? new Date();
  const hourBucket = now.toISOString().slice(0, 13);
  const { errorCode, provider } = deviceCallbackDiagnosticFields(input.provider, input.errorCode);
  const source = resolveDeviceConnectSourceById(input.connectSourceId ?? "")?.connectSourceId;
  const surface = source ?? provider;
  const failureDigest = sha256Hex(JSON.stringify([
    input.memberId ?? null, provider, source ?? null, errorCode, hourBucket,
  ]));

  await (input.sendEmail ?? sendHostedResendPlainTextEmail)({
    config: emailConfig.resend,
    idempotencyKey: `hosted-device-connect-failure/${failureDigest}`,
    ...(input.signal ? { signal: input.signal } : {}),
    subject: `Murph device connection failed — ${surface}: ${errorCode}`,
    text: [
      "A member's device connection failed.",
      "",
      `at: ${now.toISOString()}`,
      `provider: ${provider}`,
      `connect source: ${source ?? "unknown"}`,
      `error code: ${errorCode}`,
      `http status: ${input.httpStatus ?? "unknown"}`,
      "",
      "Inspect callback diagnostics for this provider around the reported time.",
    ].join("\n"),
    to: emailConfig.recipients,
  });

  return "sent";
}

export async function reportHostedDeviceConnectFailure(
  input: Parameters<typeof sendHostedDeviceConnectFailureAlert>[0],
): Promise<void> {
  try {
    await sendHostedDeviceConnectFailureAlert(input);
  } catch {
    const diagnostic = deviceCallbackDiagnosticFields(input.provider, input.errorCode);
    console.warn("Hosted device connect failure alert email failed.", diagnostic);
  }
}

// These categories describe callback admission, never the connection outcome.
// Missing proof or retired state can be an expired return or a successful revisit.
export function reportHostedDeviceCallbackRejection(input: {
  errorCode: HostedDeviceSyncCallbackProofError | "OAUTH_STATE_INVALID";
  memberId: string;
  provider: string;
}): void {
  const provider = resolveConfiguredDeviceSyncProviderManifest(input.provider)?.provider ?? "unknown";
  const at = new Date().toISOString();
  const errorCode = input.errorCode;
  console.info("Hosted device callback requires connection review.", {
    eventCode: "device-sync.callback_rejected",
    errorCode,
    provider,
  });
  const task = async () => {
    try {
      await writeHostedRuntimeLogs({
        userId: input.memberId,
        entries: [{
          at,
          component: "device-sync",
          phase: "invoke",
          eventCode: "device-sync.callback_rejected",
          errorCode,
          level: "info",
          redactedJson: { provider },
        }],
      });
    } catch {
      console.warn("Hosted device callback diagnostic write failed.", { errorCode, provider });
    }
  };
  try {
    after(task);
  } catch {
    void task();
  }
}
