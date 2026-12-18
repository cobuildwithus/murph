import { describe, expect, it } from "vitest";
import { rejectHealthWinTextEgress } from "./nudge-egress";

describe("health win text egress rejection", () => {
  it.each([
    "health-win:v1:member-1:2032-05-08",
    "health-win:v1:member-1:2032-05-08:link",
    "health-win:v1:member-1:2032-05-08:fallback",
    "health-win:v1:member-1:2032-05-08:bubble:0:link:fallback",
    "assistant.notification.requested:health-win:v1:member-1:2032-05-08",
  ])("rejects %s as non-retryable superseded", value => {
    expect(() => rejectHealthWinTextEgress(value)).toThrow(expect.objectContaining({
      code: "HEALTH_WIN_TEXT_SUPERSEDED",
      httpStatus: 409,
      retryable: false,
    }));
  });

  it.each([null, "", "health-age-ready:v1:member-1", "health-commitments:v1:member-1:2032-05-08"])(
    "ignores unrelated key %s",
    value => {
      expect(() => rejectHealthWinTextEgress(value)).not.toThrow();
    },
  );
});
