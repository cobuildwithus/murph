import { describe, expect, it } from "vitest";

import { clinicalDocumentContentDigest, hasClinicalDocumentContentDigest } from "../src/clinical-document-content.js";

// A synthetic summary: the stamps its generator puts on each copy, then clinical content.
type SummaryParts = Partial<Record<"stamp" | "authored" | "period" | "act" | "device" | "value" | "taken" | "note" | "base" | "extra", string>>;
const summary = ({
  stamp = "20261125061300", authored = stamp, period = "20200401", act = "1.2.840.114350.9", device = "(01)00643169007222",
  value = "70", taken = "20200312", note = "Heart rate 70.", base = "https://ehr.example.test/a/", extra = "",
}: SummaryParts = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><ClinicalDocument xmlns="urn:hl7-org:v3" xmlns:sdtc="urn:hl7-org:sdtc">`
  + `<id root="2.16.840.1.113883.3.${stamp}"/><effectiveTime value="${stamp}"/><versionNumber value="${stamp.slice(-2)}"/>`
  + `<author><time value="${authored}"/></author><legalAuthenticator><time value='${stamp}'/></legalAuthenticator>`
  + `<relatedDocument><parentDocument><versionNumber value="${stamp.slice(-3)}"/></parentDocument></relatedDocument>`
  + `<documentationOf><serviceEvent><effectiveTime><low value="20200101"/><high value="${period}"/></effectiveTime></serviceEvent></documentationOf>`
  + `<component><structuredBody xml:base="${base}"><component><section><id root="1.2.840.${stamp}.1"/><text>${note}<!-- copy --></text>`
  + `<entry><act><id root="${act}"/><entryRelationship><observation><effectiveTime value="${taken}"/>`
  + `<value value="${value}" unit="/min"/><participant><participantRole><id root="2.16.840.1.113883.3.3719" extension="${device}"/>`
  + `</participantRole></participant><sdtc:dischargeDispositionCode code="01"/></observation></entryRelationship></act></entry>${extra}`
  + `</section></component></structuredBody></component></ClinicalDocument>`;
const digest = (text: string, mediaType = "application/xml") => clinicalDocumentContentDigest(Buffer.from(text), mediaType);
const restamped = { stamp: "20261129210000" };

describe("clinical document content digest", () => {
  it("agrees for copies that differ only in the stamps on each copy", () => {
    expect(digest(summary())).toMatch(/^[a-f0-9]{64}$/u);
    expect(digest(summary(restamped))).toBe(digest(summary()));
    expect(digest(summary(), "text/xml")).toBe(digest(summary({ stamp: "20261201081500" }), "text/xml"));
    expect(digest(summary(), "application/xml; charset=UTF-8")).toBe(digest(summary(restamped), "application/xml; charset=UTF-8"));
  });

  it.each([
    ["an entry value", { value: "64" }],
    ["an entry date", { taken: "20200313" }],
    ["narrative text", { note: "Heart rate 64." }],
    ["an entry id another entry could reference", { act: "1.2.840.114350.10" }],
    ["a device identifier", { device: "(01)00643169007223" }],
    ["the end of the covered period", { period: "20200402" }],
    ["an author time that is not the copy's own", { authored: "20200315" }],
    ["an author time left empty", { authored: "" }],
    ["a retained attribute, even with replacement patterns", { base: "https://ehr.example.test/$$/" }],
    ["an added entry", { extra: '<entry><observation><value value="1"/></observation></entry>' }],
  ])("differs when %s changes", (_name, change) => {
    expect(digest(summary({ ...restamped, ...change }))).not.toBe(digest(summary("base" in change ? { base: "https://ehr.example.test/$/" } : {})));
  });

  it("agrees when an entry's own UUID or the covered period's end is restamped", () => {
    // A generator mints a fresh UUID for an entry act and ends a current summary's period on its own date.
    const current = (stamp: string, act: string) => summary({ stamp, act, period: stamp.slice(0, 8) });
    const fresh = "6f1c2d3e-0000-4000-8000-00000000000";
    expect(digest(current("20261129210000", fresh + "2"))).toBe(digest(current("20261125061300", fresh + "1")));
    // An entry UUID another entry cites, or one carrying an extension, is compared.
    const cited = (stamp: string, act: string) => summary({ stamp, act, extra: `<reference value="${fresh}1"/>` });
    expect(digest(cited("20261129210000", fresh + "2"))).not.toBe(digest(cited("20261125061300", fresh + "1")));
    const extended = (stamp: string, act: string) => summary({ stamp }).replace('<act><id root="1.2.840.114350.9"/>', `<act><id root="${act}" extension="7"/>`);
    expect(digest(extended("20261129210000", fresh + "2"))).not.toBe(digest(extended("20261125061300", fresh + "1")));
    // A long summary has many entry UUIDs: each is checked, and none counts toward the id limit.
    const entryId = (copy: number, index: number) => `6f1c2d3e-0000-4000-8${copy}00-${String(index).padStart(12, "0")}`;
    const long = (copy: number, extra = "") => summary({ stamp: `2026112${copy}061300`, extra: Array.from({ length: 40 },
      (_, index) => `<entry><act><id root="${entryId(copy, index)}"/></act></entry>`).join("") + extra });
    expect(digest(long(5))).toMatch(/^[a-f0-9]{64}$/u);
    expect(digest(long(9))).toBe(digest(long(5)));
    // The first copy cites one of its entries, so that id is compared there and differs.
    const cite = `<reference value="${entryId(5, 39)}"/>`;
    expect(digest(long(9, cite))).not.toBe(digest(long(5, cite)));
    // A period that ends on another date says what the summary covers.
    expect(digest(summary({ stamp: "20261129210000", period: "20261128" }))).not.toBe(digest(summary({ period: "20261124" })));
  });

  it("keeps an id that is referenced elsewhere, or carries an extension, or is not an OID or UUID", () => {
    // The first copy's entry points at its section; the second copy's section no longer matches it.
    const referenced = (stamp: string) => summary({ stamp, extra: '<reference value="1.2.840.20261125061300.1"/>' });
    expect(digest(referenced("20261129210000"))).not.toBe(digest(referenced("20261125061300")));
    const extended = (stamp: string) => summary({ stamp }).replace(`<id root="2.16.840.1.113883.3.${stamp}"/>`, `<id root="2.16.840.1.113883.3.${stamp}" extension="1"/>`);
    expect(digest(extended("20261129210000"))).not.toBe(digest(extended("20261125061300")));
    const named = (stamp: string) => summary({ stamp }).replace(`<id root="2.16.840.1.113883.3.${stamp}"/>`, `<id root="copy-${stamp}"/>`);
    expect(digest(named("20261129210000"))).not.toBe(digest(named("20261125061300")));
  });

  it("keeps an id referenced in another spelling", () => {
    const escaped = (stamp: string) => summary({ stamp, extra: '<reference value="1&#46;2.840.20261125061300.1"/>' });
    expect(digest(escaped("20261129210000"))).not.toBe(digest(escaped("20261125061300")));
    const uuid = (stamp: string) => summary({ stamp }).replace(`<id root="2.16.840.1.113883.3.${stamp}"/>`, `<id root="${stamp.slice(0, 8)}-0000-4000-8000-00000000ABCD"/>`)
      .replace("<text>", `<text>See ${"20261125".toLowerCase()}-0000-4000-8000-00000000abcd. `);
    expect(digest(uuid("20261129210000"))).not.toBe(digest(uuid("20261125061300")));
  });

  it.each([
    ["another media type", summary(), "application/pdf"],
    ["another charset", summary(), "application/xml; charset=ISO-8859-1"],
    ["another root element", '<Bundle xmlns="urn:hl7-org:v3"><id root="1.2"/></Bundle>', "application/xml"],
    ["no HL7 namespace", summary().replace(' xmlns="urn:hl7-org:v3"', ""), "application/xml"],
    ["a namespace change below the root", summary().replace("<section>", '<section xmlns="urn:example:other">'), "application/xml"],
    ["unbalanced elements", summary().replace("</section>", ""), "application/xml"],
    ["a mismatched qualified closing tag", summary().replace("</sdtc:dischargeDispositionCode>", "").replace('code="01"/>', 'code="01"></x:dischargeDispositionCode>'), "application/xml"],
    ["a stray angle bracket", summary().replace("Heart rate 70.", "Heart rate < 70."), "application/xml"],
    ["an angle bracket in an attribute", summary().replace('unit="/min"', 'unit="<min"'), "application/xml"],
    ["a closing angle bracket in an attribute", summary().replace('unit="/min"', 'unit=">min"'), "application/xml"],
    ["more section ids than it checks", summary().replace("<component><section>", '<component><section><id root="1.2.3"/></section></component>'.repeat(32) + "<component><section>"), "application/xml"],
    ["a document type declaration", summary().replace("<ClinicalDocument", '<!DOCTYPE ClinicalDocument [<!ENTITY v "70">]><ClinicalDocument'), "application/xml"],
    ["a duplicate attribute", summary().replace('unit="/min"', 'unit="/min" unit="/s"'), "application/xml"],
    ["two root elements", `${summary()}<ClinicalDocument xmlns="urn:hl7-org:v3"/>`, "application/xml"],
  ])("has no digest for %s", (_name, text, mediaType) => {
    expect(digest(text, mediaType)).toBeNull();
  });

  it("has no digest for bytes that are not UTF-8", () => {
    expect(clinicalDocumentContentDigest(Buffer.concat([Buffer.from(summary().slice(0, 60)), Buffer.from([0xff, 0xfe])]), "application/xml")).toBeNull();
  });

  it("names the media types that can have a digest", () => {
    expect(["application/xml", "text/xml", "application/xml; charset=utf-8", 'text/xml;charset="UTF-8"'].map(hasClinicalDocumentContentDigest))
      .toEqual([true, true, true, true]);
    expect(["text/html", "application/xml; charset=latin1", "application/xml; version=2"].map(hasClinicalDocumentContentDigest))
      .toEqual([false, false, false]);
  });
});
