import { describe, expect, it } from "vitest";

import {
  cleanPlaceText,
  cleanProviderName,
  cleanStateCode,
  cleanStreetLines,
  addressKey,
  isBarePlaceName,
  isCodeLikeName,
  practiceDisplayNames,
} from "@/src/lib/clinical-records/provider-display";

describe("provider display cleanup", () => {
  it("recases names typed in one case and keeps credentials, acronyms and surname prefixes", () => {
    expect(cleanProviderName("NORA BELL MD")).toBe("Nora Bell MD");
    expect(cleanProviderName("MCALLISTER FAMILY PRACTICE PLLC")).toBe("McAllister Family Practice PLLC");
    expect(cleanProviderName("MACKENZIE SPINE CARE II")).toBe("MacKenzie Spine Care II");
    expect(cleanProviderName("O'DELL PEDIATRICS OF THE NE")).toBe("O'Dell Pediatrics of the NE");
    expect(cleanProviderName("WILLOW CREEK OB/GYN P.A.")).toBe("Willow Creek OB/GYN P.A.");
    expect(cleanProviderName("MT HOLLY SE CLINIC")).toBe("Mt Holly SE Clinic");
    expect(cleanProviderName("LYNN VALLEY 2ND STREET CLINIC")).toBe("Lynn Valley 2nd Street Clinic");
    expect(cleanProviderName("ava lane family medicine")).toBe("Ava Lane Family Medicine");
    expect(cleanProviderName("SAN JOSÉ PEÑA CLINIC")).toBe("San José Peña Clinic");
  });

  it("leaves a practice's own mixed case and single-word brands alone but tidies spacing and punctuation", () => {
    expect(cleanProviderName("PrairieHealth Clinic")).toBe("PrairieHealth Clinic");
    expect(cleanProviderName("QUILLMED")).toBe("QUILLMED");
    expect(cleanProviderName("THEO GRANT HOME -COBB")).toBe("Theo Grant Home - Cobb");
    expect(cleanProviderName("  sam  reyes,,  do  ")).toBe("Sam Reyes, DO");
  });

  it("splits line breaks and run-in suites out of street lines and drops repeated lines", () => {
    expect(cleanStreetLines(["120 ELM ST STE 4"])).toEqual(["120 Elm St, Ste 4"]);
    expect(cleanStreetLines(["88 Birch Rd\r\nSuite 200"])).toEqual(["88 Birch Rd", "Suite 200"]);
    expect(cleanStreetLines(["410 HARBOR PKWY N.W. BLDG. 3"])).toEqual(["410 Harbor Pkwy NW, Bldg. 3"]);
    expect(cleanStreetLines(["9 Cedar Blvd,2nd Floor, Pond,"])).toEqual(["9 Cedar Blvd, 2nd Floor, Pond"]);
    expect(cleanStreetLines(["300 Fifth Ave Floor 3"])).toEqual(["300 Fifth Ave, Floor 3"]);
    expect(cleanStreetLines(["77 W MAIN ST #12"])).toEqual(["77 W Main St, #12"]);
    expect(cleanStreetLines(["5 Oak Ln", "5 OAK LN", " "])).toEqual(["5 Oak Ln"]);
    expect(cleanStreetLines(undefined)).toEqual([]);
  });

  it("compares two spellings of one address", () => {
    expect(addressKey(["18 PINE STREET N.E."], "COVE", "GA", "30309-1234")).toBe(addressKey(["18 Pine St NE"], "Cove", "GA", "30309"));
    expect(addressKey(["18 Pine St"], "Cove", "GA", "30309")).not.toBe(addressKey(["18 Pine Rd"], "Cove", "GA", "30309"));
  });

  it("recases cities and normalizes state codes", () => {
    expect(cleanPlaceText("LAKE-VIEW")).toBe("Lake-View");
    expect(cleanPlaceText("PORT ST LUCIE")).toBe("Port St Lucie");
    expect(cleanPlaceText("McAllen")).toBe("McAllen");
    expect(cleanPlaceText("  ")).toBeNull();
    expect(cleanStateCode(" ga ")).toBe("GA");
    expect(cleanStateCode("")).toBeNull();
  });

  it("recognizes department codes and bare office labels", () => {
    expect(isCodeLikeName("QHC_Riverside")).toBe(true);
    expect(isCodeLikeName("Do Not Use - Old Clinic")).toBe(true);
    expect(isCodeLikeName("Riverside Clinic")).toBe(false);
    expect(isBarePlaceName("Main Office")).toBe(true);
    expect(isBarePlaceName("North Cardiology")).toBe(true);
    // A city counts only when the practice lists it; another single word may be the practice's own brand.
    expect(isBarePlaceName("Riverside Office", ["RIVERSIDE"])).toBe(true);
    expect(isBarePlaceName("North Cove Office", ["North Cove"])).toBe(true);
    expect(isBarePlaceName("Hospital")).toBe(true);
    expect(isBarePlaceName("Riverside")).toBe(false);
    expect(isBarePlaceName("Zenwell")).toBe(false);
    expect(isBarePlaceName("Riverside Clinic", ["Riverside"])).toBe(false);
  });

  it("gives code-like and bare names on one portal a real practice name", () => {
    expect(practiceDisplayNames(["Quill Heart Center", "QHC_Riverside", "Riverside", "Quill Heart Center Hospital"], [[], [], ["Riverside"], []]))
      .toEqual(["Quill Heart Center", "Quill Heart Center", "Quill Heart Center", "Quill Heart Center Hospital"]);
    // A one-word name that is not a label keeps its own name rather than a sibling's.
    expect(practiceDisplayNames(["Sunfield Pediatric Group", "Zenwell", "Billing"]))
      .toEqual(["Sunfield Pediatric Group", "Zenwell", "Sunfield Pediatric Group"]);
    // A code-like spelling of a sibling takes the sibling's clean name.
    expect(practiceDisplayNames(["LARK FAMILY CARE", "Lark_Family_Care", "Main Office"]))
      .toEqual(["Lark Family Care", "Lark Family Care", "Lark Family Care"]);
    // The hospital a practice visits is not its name.
    expect(practiceDisplayNames(["Sunfield Hospital", "Sunfield Pediatric Group", "Downtown"]))
      .toEqual(["Sunfield Hospital", "Sunfield Pediatric Group", "Sunfield Pediatric Group"]);
    expect(practiceDisplayNames(["Sunfield Pediatric Group", "Theo Park Clinic_West"]))
      .toEqual(["Sunfield Pediatric Group", "Theo Park Clinic - West"]);
  });
});
