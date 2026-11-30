import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";

import {
  brandServesPlace,
  chooseLogos,
  lookupName,
  plausibleDomain,
  renderTile,
  sameOrganizationName,
  verdict,
} from "../scripts/import-context-dev-provider-logos";
import { clinicalLogoPath } from "@/src/lib/clinical-records/provider-logos";

vi.mock("@/src/lib/clinical-records/provider-logos-context-dev.json", () => ({
  default: {
    entries: { "epic-fernhill": "/clinical-provider-logos/aaaaaaaaaaaaaaaaaaaaaaaa.png", "epic-bad": "https://example.test/logo.png" },
    practices: { "athena-fernhill": ["fernhill pediatrics", "/clinical-provider-logos/bbbbbbbbbbbbbbbbbbbbbbbb.png"] },
  },
}));

const icon = (url: string, type: string, mode: string, width: number, height = width) => ({ url, type, mode, resolution: { width, height } });

describe("context.dev brand matching", () => {
  it("accepts the same organization under an organizational suffix and rejects a different specialty or name", () => {
    expect(sameOrganizationName("Fernhill Medical Group", "Fernhill Health")).toBe(true);
    expect(sameOrganizationName("Lark & Wren Associates", "Lark and Wren Associates")).toBe(true);
    expect(sameOrganizationName("PondView Health", "Pond View Health")).toBe(true);
    expect(sameOrganizationName("Fernhill Medical Group", "Fernhill Dental")).toBe(false);
    expect(sameOrganizationName("Fernhill Medical Group", "Larkspur Health")).toBe(false);
    // Hospital names many unrelated systems share need every word to agree.
    expect(sameOrganizationName("Saint Mercy Hospital", "Saint Mercy Health")).toBe(false);
    // A place name says where, not who.
    expect(sameOrganizationName("Pond Family Clinic", "Pond Dental", new Set(["pond"]))).toBe(false);
  });

  it("accepts the organization's own site and rejects listing sites and unrelated domains", () => {
    expect(plausibleDomain("fernhillhealth.org", "Fernhill Medical Group")).toBe(true);
    expect(plausibleDomain("ainmd.com", "Associates in Nephrology")).toBe(true);
    expect(plausibleDomain("healthgrades.com", "Fernhill Medical Group")).toBe(false);
    expect(plausibleDomain("fernhill.de", "Fernhill Medical Group")).toBe(false);
    expect(plausibleDomain("pondclinic.com", "Fernhill Medical Group")).toBe(false);
  });

  it("needs the brand's state or city, or its city alone for a name without a word of its own", () => {
    const place = { states: new Set(["GA"]), cities: new Set(["marsh"]) };
    expect(brandServesPlace({ state: "GA", city: "Pond" }, place)).toBe(true);
    expect(brandServesPlace({ state: "TX", city: null }, place)).toBe(false);
    expect(brandServesPlace({ state: "GA", city: "Pond" }, { ...place, cityOnly: true })).toBe(false);
    expect(brandServesPlace({ state: "GA", city: "Marsh" }, { ...place, cityOnly: true })).toBe(true);
    // The domain of the organization's own patient portal already proves who it is.
    expect(brandServesPlace({ state: null, city: null, portal: true }, place)).toBe(true);
  });

  it("explains each rejected lookup", () => {
    const facts = { domain: "fernhillhealth.org", title: "Fernhill Health", state: "GA", city: "Pond", logos: [] };
    expect(verdict("Fernhill Medical Group", facts)).toBe("no-square-logo");
    expect(verdict("Fernhill Dental", facts)).toBe("title-mismatch");
    expect(verdict("Fernhill Medical Group", { ...facts, domain: "healthgrades.com" })).toBe("domain-mismatch");
    expect(verdict("Fernhill Medical Group", { ...facts, state: null, city: null })).toBe("no-address");
    const logo = { url: "https://media.brand.dev/a.png", type: "icon", mode: "light", width: 128, height: 128 };
    expect(verdict("Fernhill Medical Group", { ...facts, logos: [logo] })).toBe("found");
  });

  it("drops legal suffixes and parentheticals from a lookup name", () => {
    expect(lookupName("Lark Family Care, P.L.L.C.")).toBe("Lark Family Care");
    expect(lookupName("Fernhill Clinic (Pond) LLC")).toBe("Fernhill Clinic");
  });

  it("chooses square marks from the brand's media host, light before dark and icons first", () => {
    const chosen = chooseLogos([
      icon("https://media.brand.dev/wide.png", "logo", "light", 400, 100),
      icon("https://media.brand.dev/dark.png", "icon", "dark", 200),
      icon("https://media.brand.dev/icon.png", "icon", "light", 64),
      icon("https://elsewhere.example/icon.png", "icon", "light", 256),
      icon("https://media.brand.dev/tiny.png", "icon", "light", 32),
      icon("https://media.brand.dev/square.png", "logo", "has_opaque_background", 300, 280),
    ]);
    expect(chosen.map(logo => logo.url)).toEqual([
      "https://media.brand.dev/icon.png", "https://media.brand.dev/square.png", "https://media.brand.dev/dark.png",
    ]);
  });
});

describe("context.dev logo tiles", () => {
  it("renders a 144-pixel PNG on white and refuses a mark that disappears on white", async () => {
    const svg = (fill: string, r: number) => Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><circle cx="100" cy="100" r="${r}" fill="${fill}"/></svg>`);
    const tile = await renderTile(svg("#1d4f91", 90));
    const meta = await sharp(tile).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["png", 144, 144]);
    const corner = await sharp(tile).extract({ left: 0, top: 0, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...corner]).toEqual([255, 255, 255]);
    await expect(renderTile(svg("#ffffff", 90))).rejects.toThrow(/faint/u);
    await expect(renderTile(svg("#1d4f91", 4))).rejects.toThrow(/faint/u);
  });
});

describe("clinical logo lookup", () => {
  it("shows a portal's brand logo only beside a practice name that carries the brand", () => {
    expect(clinicalLogoPath("epic-fernhill")).toBe("/clinical-provider-logos/aaaaaaaaaaaaaaaaaaaaaaaa.png");
    expect(clinicalLogoPath("epic-bad")).toBeUndefined();
    expect(clinicalLogoPath("athena-fernhill", "Fernhill Pediatrics - North")).toBe("/clinical-provider-logos/bbbbbbbbbbbbbbbbbbbbbbbb.png");
    expect(clinicalLogoPath("athena-fernhill", "Pond Surgery Center")).toBeUndefined();
    expect(clinicalLogoPath("athena-fernhill", "Fernhill Pediatricsplus")).toBeUndefined();
    expect(clinicalLogoPath("athena-fernhill")).toBeUndefined();
  });
});
