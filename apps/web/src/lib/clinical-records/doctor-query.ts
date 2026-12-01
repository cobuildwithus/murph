import type { LocationCell } from "./directory-geography";

export type DoctorSearchInput = { query?: string | null; city?: string | null; state?: string | null; near?: LocationCell };
export type DoctorQuery = { name: string; lastName: string; city: string; state: string; postalCode: string | null; externalSafe: boolean };

export function normalizeDoctorText(text: string | null | undefined): string {
  return (text ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ").trim().replace(/\s+/gu, " ");
}

const STATES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR GU VI AS MP".split(" "));
const CREDENTIALS = /(?:,?\s+)(?:m\.?d\.?|d\.?o\.?|ph\.?d\.?|dpm|dds|dmd|np|pa-c|aprn|fnp|facs|facp)$/iu;
// Conservative egress grammar: no prose, contact details, URLs, or medical narrative.
const NON_NAME = new Set("i my me mine patient symptoms diagnosis diagnosed cancer diabetes hiv pregnant pregnancy depression anxiety medication taking phone email address dob born appointment need please find search doctor hospital clinic treatment pain records member".split(" "));

function withoutCredentials(text: string): string {
  while (CREDENTIALS.test(text)) text = text.replace(CREDENTIALS, "").trim();
  return text;
}

function trailingPlace(text: string) {
  const trailingState = /(?:,\s*|\s+)([a-z]{2})$/iu.exec(text);
  const stateCode = trailingState?.[1]?.toUpperCase() ?? "";
  // MD alone is a credential; a separately delimited city disambiguates Maryland.
  const marylandPlace = /,\s*[^,]+,\s*MD$/iu.test(text);
  const state = STATES.has(stateCode) && (stateCode !== "MD" || marylandPlace) ? stateCode : "";
  if (state && trailingState) text = text.slice(0, trailingState.index).trim();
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
