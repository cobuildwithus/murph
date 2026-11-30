import { describe, expect, it } from "vitest";

import { ticketItemQuote } from "../src/lib/health-notifications/read";

describe("ticket notification prize quote", () => {
  it("quotes the prize as the ticket prints it", () => {
    expect(ticketItemQuote("cook dinner")).toBe('"Cook dinner"');
    expect(ticketItemQuote("  Breakfast   in bed ")).toBe('"Breakfast in bed"');
    expect(ticketItemQuote("iPhone case")).toBe('"iPhone case"');
  });

  it("is empty with no prize, so the row keeps its plain words", () => {
    expect(ticketItemQuote("")).toBe("");
    expect(ticketItemQuote("   ")).toBe("");
  });

  it("keeps a forty-character prize whole and cuts a longer one at its last whole word", () => {
    const forty = "Wash the car and vacuum the seats inside";
    expect([...forty]).toHaveLength(40);
    expect(ticketItemQuote(forty)).toBe(`"${forty}"`);
    expect(ticketItemQuote(`${forty} too`)).toBe(`"${forty}…"`);
    expect(ticketItemQuote("Cook dinner every night next week, dessert included"))
      .toBe('"Cook dinner every night next week…"');
  });

  it("cuts one very long word at forty characters without splitting an emoji", () => {
    expect(ticketItemQuote("a".repeat(60))).toBe(`"A${"a".repeat(39)}…"`);
    const family = "👨‍👩‍👧";
    const quote = ticketItemQuote(family.repeat(45));
    expect(quote).toBe(`"${family.repeat(40)}…"`);
  });
});
