// Display cleanup for published directory names and addresses. Practices type
// these themselves, so many arrive in capitals, with suites run into the street
// or with line breaks. Search keeps matching the published text; only what a
// member reads is rewritten here.

// Capitalized words that stay capitalized: credentials, entity suffixes,
// medical units and the acronyms practices most often write in capitals in
// their own mixed-case names. Words without a vowel (MD, PLLC, NW) stay
// capitalized unless they are a common abbreviation listed below. Y counts as
// a vowel, so Lynn and Byrd read as names.
const ACRONYMS = new Set([
  "ACC", "ACH", "ACP", "AFC", "AHC", "AHN", "AHP", "AHS", "ALF", "AMC", "AMG", "APC", "APRN", "ARNP", "ASC", "BSA",
  "CAMC", "CHI", "CHOP", "COVID", "DBA", "DCI", "DME", "DO", "ECU", "EEG", "EKG", "EMG", "EMS", "ENT", "ER", "GI", "GYN",
  "HCA", "HIV", "HMA", "ICU", "IMA", "IMC", "IMG", "IOP", "IP", "IV", "IVF", "LASIK", "LTAC", "LTACH", "MDVIP",
  "MRI", "MSU", "MUSC", "NICU", "NYU", "OA", "OB", "OBGYN", "OD", "OP", "OSF", "OT", "PA", "PET", "PICU", "POB",
  "PPO", "SE", "UAB", "UAMS", "UC", "UCI", "UCLA", "UCSD", "UCSF", "UF", "UHC", "UHS", "UMC", "UNC", "UPHS", "UPMC", "US",
  "USA", "USC", "USF", "UT", "UTMB", "UVA", "UW", "VA", "VCU", "VNA", "WVU", "YMCA",
  // Postal state codes that are not also ordinary words in a name.
  "AK", "AR", "AZ", "CA", "CT", "DC", "FL", "GA", "IA", "ID", "IL", "KS", "KY", "MA", "MI", "MN", "MO", "MS",
  "NC", "ND", "NE", "NH", "NJ", "NM", "NV", "NY", "PR", "RI", "SC", "SD", "TN", "TX", "VT", "WA", "WI", "WV", "WY",
]);
// Vowelless abbreviations written with one capital.
const ABBREVIATIONS = new Set([
  "BLDG", "BLVD", "CNTR", "CNTY", "CTR", "CTY", "DR", "DRS", "FT", "GRP", "HLTH", "HTS", "HWY", "JR", "LN", "MGMT",
  "MGT", "MT", "MTN", "NSG", "PHYS", "PK", "PKWY", "PL", "PLZ", "PSYCH", "RD", "RM", "RT", "SQ", "SR", "ST", "STE",
  "LTD", "SVC", "SVCS", "TRL", "TWP",
]);
// Streets keep compass points and route prefixes in capitals; everything else reads as words.
const STREET_CAPITALS = new Set(["N", "S", "E", "W", "NE", "NW", "SE", "SW", "PO", "US", "SR", "CR", "FM", "RR"]);
const SMALL_WORDS = new Set(["a", "an", "and", "as", "at", "by", "for", "in", "of", "on", "or", "the", "to", "with"]);
const ROMAN = /^(?:II|III|IV|VI|VII|VIII|IX|XI|XII)$/u;
const MAC_NAMES = new Set(["MACARTHUR", "MACDONALD", "MACDOUGALL", "MACGREGOR", "MACKAY", "MACKENZIE", "MACLEAN",
  "MACLEOD", "MACMILLAN", "MACNEIL", "MACPHERSON"]);
const SUITE = String.raw`(?:suite|ste|unit|bldg|building|floor|fl|room|rm|apt|dept|lot)\b\.?\s*#?\s*[\w-]+|#\s*[\w-]+|\d+(?:st|nd|rd|th)\s+(?:floor|fl)\b`;
const SUITE_RUN_IN = new RegExp(String.raw`(?<=[^,\s])\s+(?=(?:${SUITE})(?:\s|,|$))`, "giu");

function capitalize(word: string) {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function caseWord(word: string, mode: "name" | "place", first: boolean): string {
  const letters = word.replace(/[^\p{L}]/gu, "").toUpperCase();
  if (!letters) return word;
  return fixedCase(word) ?? (mode === "place" ? placeCase(word, letters) : nameCase(word, letters, first)) ?? surnameCase(word, letters);
}

// Ordinals, words with digits and dotted initials.
function fixedCase(word: string) {
  if (/^\d+(?:ST|ND|RD|TH)$/iu.test(word)) return word.toLowerCase();
  if (/\d/u.test(word) || word.includes(".") && /^(?:[A-Za-z]\.)+[A-Za-z]?$/u.test(word)) return word.toUpperCase();
  return undefined;
}

function placeCase(word: string, letters: string) {
  return STREET_CAPITALS.has(letters) && letters.length === word.replace(/\.$/u, "").length ? word.toUpperCase() : undefined;
}

function nameCase(word: string, letters: string, first: boolean) {
  if (!first && SMALL_WORDS.has(word.toLowerCase())) return word.toLowerCase();
  const vowelless = !/[AEIOUYÀ-ÆÈ-ÏÒ-ÖØ-Ý]/u.test(letters) && !ABBREVIATIONS.has(letters);
  return letters.length === 1 || ROMAN.test(letters) || ACRONYMS.has(letters) || vowelless ? word.toUpperCase() : undefined;
}

function surnameCase(word: string, letters: string) {
  if (/^MC[A-Z]{2,}/iu.test(word) && /[AEIOUY]/iu.test(word.slice(2))) return "Mc" + capitalize(word.slice(2));
  if (MAC_NAMES.has(letters)) return "Mac" + capitalize(word.slice(3));
  const apostrophe = /^([OD])'([A-Za-z].*)$/iu.exec(word);
  return apostrophe ? apostrophe[1]!.toUpperCase() + "'" + capitalize(apostrophe[2]!) : capitalize(word);
}

// Hyphens and slashes join words that are each cased on their own.
function recase(text: string, mode: "name" | "place") {
  let first = true;
  return text.replace(/[\p{L}\p{N}'.&]+/gu, (token) => {
    const cased = caseWord(token, mode, first);
    first = false;
    return cased;
  });
}

// A whole string in one case reads as shouting; mixed case is the practice's own choice.
function isShouting(text: string) {
  return /\p{Lu}/u.test(text) && !/\p{Ll}/u.test(text) || !/\p{Lu}/u.test(text) && /\p{Ll}{2}/u.test(text);
}

function tidy(text: string) {
  return text
    .replace(/[\s ]+/gu, " ")
    .replace(/\s+,/gu, ",")
    .replace(/,(?=\S)/gu, ", ")
    .replace(/(?:,\s*){2,}/gu, ", ")
    .replace(/(?<=\S)\s+-(?=[^\s-])|(?<=[^\s-])-\s+(?=\S)/gu, " - ")
    .replace(/^[\s.,;:/-]+|[\s,;:/-]+$/gu, "")
    .trim();
}

/** A practice or hospital name as a member reads it. Single words stay as written; they are often brand acronyms. */
export function cleanProviderName(name: string): string {
  const text = tidy(name);
  if (!text) return name.trim();
  if (!isShouting(text) || (text.match(/\p{L}{2,}/gu) ?? []).length < 2) return text;
  return recase(text, "name");
}

/** A city or street line, recased when it arrives in one case. */
export function cleanPlaceText(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const tidied = tidy(text);
  if (!tidied) return null;
  return isShouting(tidied) ? recase(tidied, "place") : tidied;
}

/** Street lines with line breaks split out and a run-in suite moved after a comma. */
export function cleanStreetLines(lines: readonly string[] | undefined): string[] {
  const cleaned: string[] = [];
  for (const line of lines ?? []) {
    for (const part of line.split(/[\r\n]+/u)) {
      const text = cleanPlaceText(part.replace(/\bN\.\s?([EW])\.?(?=\s|,|$)|\bS\.\s?([EW])\.?(?=\s|,|$)/giu,
        (match) => match.replace(/[.\s]/gu, "").toUpperCase()));
      if (!text) continue;
      const split = text.replace(SUITE_RUN_IN, ", ");
      if (cleaned.at(-1)?.toLowerCase() !== split.toLowerCase()) cleaned.push(split);
    }
  }
  return cleaned;
}

export function cleanStateCode(state: string | null | undefined): string | null {
  const text = typeof state === "string" ? state.trim() : "";
  if (!text) return null;
  return /^[A-Za-z]{2}$/u.test(text) ? text.toUpperCase() : cleanPlaceText(text);
}

/**
 * Names that read as internal codes, such as a department prefix joined with
 * an underscore ("ABC_Northside"). A member should see a real practice name.
 */
export function isCodeLikeName(name: string): boolean {
  return /_/u.test(name) || /\bdo not use\b/iu.test(name);
}

/** Letters and digits only, for comparing two spellings of one name or address. */
export function directoryDisplayKey(...parts: readonly (string | null | undefined)[]): string {
  return parts.map(part => (part ?? "").toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim()).join("|");
}

// Spelled-out street words and their abbreviations, so two spellings of one address compare equal.
const STREET_ABBREVIATIONS: Record<string, string> = {
  avenue: "ave", boulevard: "blvd", building: "bldg", circle: "cir", court: "ct", drive: "dr", east: "e", floor: "fl",
  highway: "hwy", lane: "ln", north: "n", northeast: "ne", northwest: "nw", parkway: "pkwy", place: "pl", road: "rd",
  south: "s", southeast: "se", southwest: "sw", street: "st", suite: "ste", terrace: "ter", west: "w",
};

/** One address as a comparable key: "593 EDDY STREET" and "593 Eddy St" in ZIP 02903-4923 and 02903 agree. */
export function addressKey(street: readonly string[], city: string | null, state: string | null, postalCode: string | null): string {
  const words = directoryDisplayKey(cleanStreetLines(street).join(" ")).split(" ").map(word => STREET_ABBREVIATIONS[word] ?? word);
  return directoryDisplayKey(words.join(" "), city, state, postalCode?.slice(0, 5));
}

const SUITE_PART = new RegExp(String.raw`(?:^|,)\s*(?:${SUITE})(?=\s*(?:,|$))`, "giu");

/**
 * The address without its suite, floor or room: the building. A building has
 * many tenants, so a match by it alone is weaker evidence than addressKey.
 * Empty when nothing but a unit is left.
 */
export function buildingKey(street: readonly string[], city: string | null, state: string | null, postalCode: string | null): string {
  const lines = cleanStreetLines(street).map(line => line.replace(SUITE_PART, "").replace(/^[,\s]+|[,\s]+$/gu, "")).filter(Boolean);
  return lines.length ? addressKey(lines, city, state, postalCode) : "";
}

const ENTITY_SUFFIX = /[,\s]+(?:inc|incorporated|llc|pllc|pc|pa|psc|sc|ltd|llp|lp|corp|corporation|p\.l\.l\.c|p\.s\.c|p\.c|p\.a|s\.c)\.?$/iu;

/** A practice name without its legal-entity suffix: "Lark Family Care, P.C." is "Lark Family Care". */
export function withoutEntitySuffix(name: string): string {
  let text = name.trim();
  while (ENTITY_SUFFIX.test(text)) text = text.replace(ENTITY_SUFFIX, "").trim();
  return text;
}

// Words that name where an office is rather than whose it is.
const PLACE_WORDS = new Set(["campus", "central", "downtown", "east", "location", "main", "midtown", "north", "office",
  "offices", "satellite", "site", "south", "test", "testing", "uptown", "west"]);
// A department or a service a practice lists on its own, such as "Cardiology" or "Billing".
const DEPARTMENT_WORDS = new Set(["admin", "administration", "asc", "billing", "business", "cardiology", "clinic",
  "closed", "dental", "dermatology", "emergency", "endocrinology", "gastroenterology", "health", "home", "hospice",
  "hospital", "imaging", "infusion", "inpatient", "lab", "laboratory", "medical", "neurology", "nursing", "obgyn",
  "oncology", "orthopaedics", "orthopedics", "outpatient", "pediatric", "pediatrics", "podiatry", "psychiatry",
  "radiology", "rehab", "research", "surgery", "telehealth", "telemedicine", "therapy", "ultrasound", "urology",
  "virtual"]);

/**
 * A department label that says nothing about whose practice it is: office
 * words alone ("Main Office"), one department word ("North Cardiology") or
 * the name of a city the practice lists ("Marietta"). Any other name, even a
 * single word, may be a practice's own brand and stays.
 */
export function isBarePlaceName(name: string, cities: readonly (string | null | undefined)[] = []): boolean {
  const words = directoryDisplayKey(name).split(" ").filter(Boolean);
  const rest = words.filter(word => !PLACE_WORDS.has(word));
  if (!rest.length || rest.length === 1 && DEPARTMENT_WORDS.has(rest[0]!)) return true;
  // A city's own words stay: "North Cove Office" names the city North Cove.
  return cities.some(city => {
    const key = directoryDisplayKey(city);
    const own = new Set(key.split(" "));
    return Boolean(key) && words.filter(word => own.has(word) || !PLACE_WORDS.has(word)).join(" ") === key;
  });
}

// Places of service a practice lists, such as the hospital its doctors visit.
const SERVICE_PLACE = /\b(?:asc|ambulatory|emergency|er|hosp|hospital|inpatient|ip|ltac|medical center|nursing|op|outpatient|out patient|snf|surgery center|surgical center)\b/iu;

/**
 * Display names for the practices one portal publishes, broadest first. A
 * code-like name takes a sibling spelled the same way, else the portal's
 * practice name when it starts with a department code, else its own words.
 * A bare office label takes the portal's practice name: its broadest name
 * that is neither a bare label nor a place of service. cities[i] lists the
 * cities of names[i].
 */
export function practiceDisplayNames(names: readonly string[], cities: readonly (readonly string[])[] = []): string[] {
  const cleaned = names.map(cleanProviderName);
  const bare = (name: string, index: number) => isBarePlaceName(name, cities[index]);
  const named = cleaned.filter((_, index) => !isCodeLikeName(names[index]!));
  const labelled = cleaned.filter((name, index) => !isCodeLikeName(names[index]!) && !bare(name, index));
  const brand = labelled.find(name => !SERVICE_PLACE.test(name)) ?? labelled[0];
  return names.map((name, index) => {
    if (!isCodeLikeName(name)) return bare(cleaned[index]!, index) && brand ? brand : cleaned[index]!;
    const key = directoryDisplayKey(name);
    const sibling = named.find(candidate => directoryDisplayKey(candidate) === key);
    if (sibling) return sibling;
    const prefixed = /^[A-Za-z0-9]{2,6}_/u.test(name) || /\bdo not use\b/iu.test(name);
    const words = cleanProviderName(name.replace(/\s*_+\s*/gu, " - "));
    return (prefixed || bare(words, index)) && brand ? brand : words || cleaned[index]!;
  });
}
