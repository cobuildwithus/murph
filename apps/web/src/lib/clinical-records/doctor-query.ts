import type { LocationCell } from "./directory-geography";

export type DoctorSearchInput = { query?: string | null; city?: string | null; state?: string | null; near?: LocationCell };
export type DoctorQuery = { name: string; lastName: string; city: string; state: string; postalCode: string | null; externalSafe: boolean };

export function normalizeDoctorText(text: string | null | undefined): string {
  return (text ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ").trim().replace(/\s+/gu, " ");
}

const STATES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR GU VI AS MP".split(" "));
const EXPLICIT_CREDENTIALS = /(?:,\s*|\s+)(?:m\.d\.?|d\.o\.?|ph\.d\.?|pa-c|aprn|fnp|dpm|dds|dmd|facs|facp)$/iu;
const SHORT_CREDENTIALS = /(?:,\s*|\s+)(?:md|do|phd|np|pa)$/iu;
// Conservative egress grammar: no prose, contact details, URLs, or medical narrative.
const NON_NAME = new Set("i my me mine patient symptoms diagnosis diagnosed cancer diabetes hiv pregnant pregnancy depression anxiety medication taking phone email address dob born appointment need please find search doctor hospital clinic treatment pain records member".split(" "));

function stripCredentialOnce(text: string): string | null {
  const explicit = EXPLICIT_CREDENTIALS.exec(text);
  if (explicit) {
    const remainder = text.slice(0, explicit.index).trim();
    if (remainder) return remainder;
  }
  const short = SHORT_CREDENTIALS.exec(text);
  if (short) {
    const remainder = text.slice(0, short.index).trim();
    const hasComma = short[0].trimStart().startsWith(",");
    const words = normalizeDoctorText(remainder).split(" ").filter(Boolean);
    // Keep ambiguous two-word names like "Elara Do" intact unless separated by a comma or preceded by >= 2 name words.
    if (remainder && (hasComma || words.length >= 2)) return remainder;
  }
  return null;
}

function withoutCredentials(text: string): string {
  for (;;) {
    const next = stripCredentialOnce(text);
    if (next === null) return text;
    text = next;
  }
}

function trailingPlace(text: string) {
  const trailingState = /(?:,\s*|\s+)([a-z]{2})$/iu.exec(text);
  const stateCode = trailingState?.[1]?.toUpperCase() ?? "";
  const hasComma = Boolean(trailingState?.[0].trimStart().startsWith(","));
  const beforeState = trailingState ? text.slice(0, trailingState.index).trim() : text;
  const beforeWords = normalizeDoctorText(beforeState).split(" ").filter(Boolean);
  // MD alone is a credential; a separately delimited city disambiguates Maryland.
  const marylandPlace = /,\s*[^,]+,\s*MD$/iu.test(text);
  // Never strip a two-letter surname ("Dr. Elara Ma") unless delimited by comma or preceded by >= 2 words.
  const stateEligible = STATES.has(stateCode) && (stateCode !== "MD" || marylandPlace) && (hasComma || beforeWords.length >= 2);
  const state = stateEligible ? stateCode : "";
  if (state && trailingState) text = beforeState;
  text = withoutCredentials(text);
  const split = /^(.*\S)\s*,\s*([^,]+)$/u.exec(text);
  // A full name before a comma leaves a city; a one-word surname is reversed below.
  if (split && normalizeDoctorText(split[1]).split(" ").length >= 2) {
    return { name: withoutCredentials(split[1]!), city: split[2]!, state };
  }
  if (state && !text.includes(",")) {
    const words = text.split(/\s+/u);
    if (words.length > 2) return { name: words.slice(0, 2).join(" "), city: words.slice(2).join(" "), state };
  }
  return { name: text, city: "", state };
}

function safeExternalName(name: string, words: string[], city: string, state: string): boolean {
  if (!/^[\p{L}\p{M}\s.'’,-]+$/u.test(name) || words.length < 2 || words.length > 4) return false;
  if (!words.every(word => /^[a-z]{1,35}$/u.test(word) && !NON_NAME.has(word))) return false;
  if (state && !STATES.has(state)) return false;
  if (!/^[\p{L}\p{M}\s.'’-]*$/u.test(city)) return false;
  const cityWords = normalizeDoctorText(city).split(" ");
  return city.length <= 60 && cityWords.length <= 4 && cityWords.every(word => !NON_NAME.has(word));
}

export function parseDoctorQuery(input: DoctorSearchInput): DoctorQuery {
  const raw = input.query?.trim() ?? "";
  let text = raw.replace(/^dr\.?\s+/iu, "");
  const postalCode = /(?:^|[\s,])(\d{5})(?:-?\d{4})?$/u.exec(text)?.[1] ?? null;
  if (postalCode) text = text.replace(/(?:^|[\s,])\d{5}(?:-?\d{4})?$/u, "").trim();
  const place = trailingPlace(text);
  text = place.name;
  const reversed = /^([^,]+),\s*([^,]+)$/u.exec(text);
  if (reversed) text = `${reversed[2]} ${reversed[1]}`;
  const name = normalizeDoctorText(text);
  const words = name.split(" ").filter(Boolean);
  const city = input.city?.trim() || place.city;
  const state = input.state?.trim().toUpperCase() || place.state;
  return { name, lastName: words.at(-1) ?? "", city: normalizeDoctorText(city), state, postalCode,
    externalSafe: raw.length <= 120 && safeExternalName(text, words, city, state) };
}
