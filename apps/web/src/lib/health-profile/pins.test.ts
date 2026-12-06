import { expect, it, vi } from "vitest";
import { profileAge } from "./age";
import { publishedPins } from "./pins";
import { openPinRows, pinTarget, type Selector } from "./storage";
import { sealHealthTexts } from "../health-wins/crypto";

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

it("upgrades a frozen milestone pin while preserving live selectors and its stored revision", async () => {
  const card = { id: "fixture-opaque-pin-card", kind: "lab_range", filter: "Labs", theme: "labs",
    title: { number: "92", measure: "glucose" }, subtitle: "", source_note: "", share: { caption_tips: [] },
    chart: { type: "gauge", value: 92, unit: "mg/dL", range: { source: "fixture" }, date: "2037-04-19" } } as const;
  const selectors: Selector[] = [{ kind: "milestone", card, pinnedOn: "2037-04-20" }, { kind: "age" }, { kind: "streak", gameId: "fixture-game" }];
  const sealed = await sealHealthTexts(selectors.map((selector, i) => ({
    ...pinTarget("fixture-owner", `fixture-pin-${i}`), value: JSON.stringify(selector),
  })));
  const rows = selectors.map((selector, position) => ({ memberId: "fixture-owner", sourceKind: selector.kind,
    sourceKey: `fixture-pin-${position}`, position, specEncrypted: sealed[position], refreshedAt: new Date(0) }));
  const opened = await openPinRows("fixture-owner", rows);
  expect(opened.map(pin => pin.stored)).toEqual([
    { ...selectors[0], card: { ...card, measure: "glucose" } }, selectors[1], selectors[2],
  ]);
  const [published] = await publishedPins("fixture-owner", opened.slice(0, 1));
  expect(published).toMatchObject({ pinnedOn: "2037-04-20", card: { ...card, measure: "glucose" } });
  expect(opened[0].row).toBe(rows[0]);
});
