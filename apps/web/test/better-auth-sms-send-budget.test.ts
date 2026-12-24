import { describe, expect, it, vi } from "vitest";
import { reserveSmsSend, type HostedAuthSmsSource } from "../src/lib/better-auth/sms-send-budget";

vi.mock("server-only", () => ({}));

const minute = 60_000;
const day = 24 * 60 * minute;
const local = "+14155550135";
const overseas = "+447700900123";

function budget() {
  let value: string | null = null;
  return (now: number, source: HostedAuthSmsSource, phoneNumber = local) => {
    value = reserveSmsSend(value, now, { source, phoneNumber });
    return value;
  };
}

describe("rolling SMS spending admission", () => {
  it("expires only the oldest reservation across a day boundary", () => {
    const send = budget();
    send(0, "credential", overseas);
    for (let i = 0; i < 4; i++) send(day - minute, "credential", overseas);
    expect(() => send(day - 1, "native")).toThrow(expect.objectContaining({ code: "AUTH_RATE_LIMITED" }));
    send(day, "browser", overseas);
    expect(() => send(day, "credential")).toThrow(expect.objectContaining({ httpStatus: 429 }));
    send(2 * day - minute, "native", overseas);
  });

  it.each(["browser", "native"] as const)("protects the other public channel from %s", (source) => {
    const send = budget();
    send(0, source, overseas);
    send(1, source, overseas);
    expect(() => send(2, source, overseas)).toThrow();
    send(3, source);
    send(4, source);
    expect(() => send(minute, source)).toThrow();
    send(minute, source === "browser" ? "native" : "browser", overseas);
    send(minute, "credential", overseas);
    send(minute, "credential");
    send(minute, "credential");
    expect(() => send(minute, "credential")).toThrow();
  });

  it("keeps both burst limits rolling and does not count denials", () => {
    const send = budget();
    send(0, "native");
    for (let i = 0; i < 5; i++) send(minute - 1, "native");
    expect(() => send(minute - 1, "native")).toThrow();
    for (let i = 0; i < 6; i++) send(minute - 1, "browser");
    expect(() => send(minute - 1, "credential")).toThrow();
    send(minute, "native");
    expect(() => send(minute, "credential")).toThrow();
    for (let i = 0; i < 7; i++) send(2 * minute, "credential");
    expect(() => send(3 * minute, "credential")).toThrow();
  });

  it("stores only the amount, source and timestamp and defaults to the higher tier", () => {
    const send = budget();
    expect(JSON.parse(send(1, "browser", local))).toEqual([{ at: 1, source: "browser", cents: 50 }]);
    expect(JSON.parse(send(2, "native", local + "0"))[1]).toEqual({ at: 2, source: "native", cents: 200 });
  });

  it.each(["", "[]", "{}", '[{"at":5,"source":"native","cents":-1}]'])("fails closed on malformed storage", (value) => {
    expect(() => reserveSmsSend(value, 10, { phoneNumber: local, source: "native" })).toThrow();
  });
});
