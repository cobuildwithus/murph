import { expect, it, vi } from "vitest";
import { profileAge } from "./age";
import { publishedPins } from "./pins";

it("rebuilds a stored live age selector as a title and subtitle on each read", async () => {
  const read = vi.spyOn(profileAge, "read");
  const pin = { stored: { kind: "age" }, row: { memberId: "fixture", sourceKind: "age", sourceKey: "age",
    position: 0, specEncrypted: "sealed", refreshedAt: new Date() } } as const;
  for (const value of [38.5, 38.2]) {
    read.mockResolvedValue({ value, gap: -1, revision: String(value), timeZone: "UTC" });
    const [published] = await publishedPins("fixture", [pin]);
    expect(published).toMatchObject({ key: "age", revision: String(value), card: { kind: "biological_age",
      theme: "age", title: { number: value.toFixed(1), measure: "years" }, subtitle: "Biological age" } });
    expect(published.card.chart).toEqual({ type: "hidden" });
  }
});
