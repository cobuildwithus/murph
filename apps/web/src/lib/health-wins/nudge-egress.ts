import "server-only";

import { HOSTED_HEALTH_WIN_NOTIFICATION_KEY_PREFIX } from "@murphai/hosted-execution/orchestration-control";
import { hostedOnboardingError } from "../hosted-onboarding/errors";

const HEALTH_WIN_TEXT_MAILBOX_PREFIX =
  `assistant.notification.requested:${HOSTED_HEALTH_WIN_NOTIFICATION_KEY_PREFIX}`;

/** Keep this reject-only gate while queued or already-imported win texts can still drain. */
export function rejectHealthWinTextEgress(value: string | null): void {
  if (
    value?.startsWith(HOSTED_HEALTH_WIN_NOTIFICATION_KEY_PREFIX)
    || value?.startsWith(HEALTH_WIN_TEXT_MAILBOX_PREFIX)
  ) {
    throw hostedOnboardingError({
      code: "HEALTH_WIN_TEXT_SUPERSEDED",
      httpStatus: 409,
      message: "Health win texts are disabled.",
      retryable: false,
    });
  }
}
