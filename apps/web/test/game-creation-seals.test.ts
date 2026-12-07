import { expect, it, vi } from "vitest";
import { sealGameTexts } from "../src/lib/game/crypto";

const m = vi.hoisted(() => ({ seal: vi.fn() }));
vi.mock("@/src/lib/hosted-crypto/secure-box", () => ({ sealHostedUserSecureBoxStrings: m.seal }));

it("seals all invite labels in one call while binding each field and preserving missing slots", async () => {
  const fields = Array.from({ length: 18 }, (_, index) => ({
    table: "game_contact_label" as const, rowId: "creator",
    field: index % 2 ? "relationship" : "name", value: index === 5 ? null : String(index),
  }));
  m.seal.mockImplementation(async ({ entries }: { entries: { value: string }[] }) => entries.map(e => "sealed-" + e.value));
  const result = await sealGameTexts("creator", fields);
  expect(result).toEqual(fields.map(f => f.value === null ? null : "sealed-" + f.value));
  expect(m.seal).toHaveBeenCalledExactlyOnceWith({
    lane: "hosted-member-private-field", userId: "creator", entries: fields.filter(f => f.value !== null).map(f => ({
      value: f.value, scope: "weekly-game", aad: { table: f.table, field: f.field, rowId: f.rowId, purpose: "weekly-game" },
    })),
  });
});
