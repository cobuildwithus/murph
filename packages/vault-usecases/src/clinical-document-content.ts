import { createHash } from "node:crypto";

// A clinical document summary (C-CDA) is generated again on every download,
// and the generator stamps the copy: its own ids, version and generation time.
// Across real downloads of unchanged summaries, only these differed. Each one
// is ignored only with evidence that it is such a stamp, so a correction still
// differs:
// - the ids of the document and its top-level sections, when shaped as an OID
//   or UUID, carrying no extension, and referenced nowhere else in the document;
// - a top-level entry act's id on the same terms, but only as a UUID, which a
//   generator mints per copy: an OID names a record other documents can cite;
// - the document's version and its parent document's version, as digits;
// - the document's generation time, author and signature times equal to it or
//   up to a minute after it (a generator that crosses a second while writing
//   stamps them a second later), and the end of the period it covers when that
//   is the generation date.
// Everything else is compared: other entry ids and entries, every other
// attribute, narrative, comments, processing instructions and embedded media.
type Stamp = { attribute: "root" | "value"; evidence: "identifier" | "uuid" | "version" | "generated" | "generatedCopy" | "generatedDate" };
const STAMPS = new Map<string, Stamp>([
  ["ClinicalDocument/id", { attribute: "root", evidence: "identifier" }],
  ["ClinicalDocument/component/structuredBody/component/section/id", { attribute: "root", evidence: "identifier" }],
  ["ClinicalDocument/component/structuredBody/component/section/entry/act/id", { attribute: "root", evidence: "uuid" }],
  ["ClinicalDocument/versionNumber", { attribute: "value", evidence: "version" }],
  ["ClinicalDocument/relatedDocument/parentDocument/versionNumber", { attribute: "value", evidence: "version" }],
  ["ClinicalDocument/effectiveTime", { attribute: "value", evidence: "generated" }],
  ["ClinicalDocument/author/time", { attribute: "value", evidence: "generatedCopy" }],
  ["ClinicalDocument/legalAuthenticator/time", { attribute: "value", evidence: "generatedCopy" }],
  ["ClinicalDocument/documentationOf/serviceEvent/effectiveTime/high", { attribute: "value", evidence: "generatedDate" }],
]);
const STAMP_DEPTH = 8;
// Each document or section id is searched for across the whole document, so a
// summary with more is compared by bytes. Entry UUIDs are counted in one pass.
const MAX_IDENTIFIERS = 32;
// Every UUID-shaped run, overlapping ones included, so each count is its number of occurrences.
const UUID_RUN = /(?=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))/gu;
const NAMESPACE = "urn:hl7-org:v3";
const IDENTIFIER = /^(?:[0-2](?:\.(?:0|[1-9][0-9]*))+|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$/u;
const UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/u;
const VERSION = /^[0-9]{1,9}$/u;
const TIMESTAMP = /^[0-9]{4,14}(?:\.[0-9]{1,4})?(?:[+-][0-9]{4})?$/u;
const WHOLE_SECOND = /^([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([+-][0-9]{4})?$/u;
const MAX_STAMP_DELAY_MS = 60_000;

// Epic renders a clinical note again on each download and names each citation
// anchor afresh: `epiccitedata` or `epiccitedisp` and a new UUID. Across real
// downloads of unchanged notes, only these differed, plus Epic's own RTF header
// version control word (`{\rtf1\epicV<digits>\`) across Epic releases. An anchor
// is left out only where it names nothing else: in HTML, an `id` value found once
// in the note; in RTF, a bookmark name found only at that bookmark's start and end.
const NOTE_ANCHOR = /epiccite(?:data|disp)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;
const RTF_EPIC_VERSION = /^\{\\rtf1\\epicV[0-9]{1,9}(?=\\)/u;

// Strict on purpose: anything outside this shape has no digest. No DTD (so no
// entities it could define), and no `<` or `>` inside an attribute value, so a
// text extraction that strips tags sees the same text from equal digests.
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/([A-Za-z_][\w.:-]*)\s*>|<([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))*)\s*(\/?)>|</gu;
const ATTRIBUTE = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;

type Attribute = { value: string; start: number };
type Blank = { start: number; end: number; identifier?: "searched" | "counted" };

type ContentFormat = "xml" | "html" | "rtf";

/** XML, HTML or RTF, in UTF-8 if a charset is named; null for any other document. */
function contentFormat(mediaType: string): ContentFormat | null {
  const [type, ...parameters] = mediaType.split(";").map((part) => part.trim().toLowerCase());
  if (!parameters.every((parameter) => /^charset=(?:utf-8|"utf-8")$/u.test(parameter))) return null;
  if (type === "application/xml" || type === "text/xml") return "xml";
  if (type === "text/html") return "html";
  return type === "text/rtf" || type === "application/rtf" ? "rtf" : null;
}

/**
 * Whether a document Epic returned for this query is rendered again on each
 * download, so it compares by its content digest: a summary (category
 * `summary-document`) as XML, and a clinical note as HTML or RTF (see the web
 * app's Epic policy). A stored document changes its bytes only when edited, so
 * a note's XML, whose ids and dates a correction changes together, and every
 * other query compare by bytes. A renamed scope only makes its documents
 * compare by bytes again.
 */
export function isRerenderedClinicalDocument(queryScopeId: unknown, mediaType: string): boolean {
  const format = contentFormat(mediaType);
  if (queryScopeId === "document-references-summaries") return format === "xml";
  return queryScopeId === "document-references-notes" && (format === "html" || format === "rtf");
}

/**
 * A digest of what a rendered clinical document says, leaving out only the
 * stamps its renderer puts on each copy, so two downloads of an unchanged
 * summary or note agree. Null for any other document, and for a summary that
 * cannot be read strictly: those compare by their exact bytes.
 */
export function clinicalDocumentContentDigest(bytes: Uint8Array, mediaType: string): string | null {
  const format = contentFormat(mediaType);
  const text = format === null ? null : decodeUtf8(bytes);
  if (text === null) return null;
  return format === "xml" ? summaryDigest(text) : noteDigest(text, format!);
}

function summaryDigest(text: string): string | null {
  const blanks = findStamps(text);
  if (blanks === null) return null;
  if (blanks.filter((blank) => blank.identifier === "searched").length > MAX_IDENTIFIERS) return null;
  // An id referenced elsewhere in the document, in any spelling, is part of what it says.
  const references = blanks.some((blank) => blank.identifier) ? decodeCharacterReferences(text).toLowerCase() : "";
  const uuids = new Map<string, number>();
  if (blanks.some((blank) => blank.identifier === "counted")) {
    for (const [, uuid] of references.matchAll(UUID_RUN)) uuids.set(uuid!, (uuids.get(uuid!) ?? 0) + 1);
  }
  const hash = createHash("sha256");
  let last = 0;
  for (const { start, end, identifier } of blanks) {
    const value = text.slice(start, end).toLowerCase();
    if (identifier === "searched" && references.indexOf(value) !== references.lastIndexOf(value)) continue;
    if (identifier === "counted" && uuids.get(value) !== 1) continue;
    // A removed stamp hashes as `<`, which no attribute value can contain.
    hash.update(text.slice(last, start)).update("<");
    last = end;
  }
  return hash.update(text.slice(last)).digest("hex");
}

/** The text between the note's citation anchors (and after any Epic RTF version header), so equal digests mean equal text everywhere else. */
function noteDigest(text: string, format: "html" | "rtf"): string {
  const versionMatch = format === "rtf" ? RTF_EPIC_VERSION.exec(text) : null;
  const bodyStart = versionMatch ? versionMatch[0].length : 0;
  // An anchor referenced elsewhere, in any spelling, is part of what the note says.
  const references = (format === "html" ? decodeCharacterReferences(text) : text).toLowerCase();
  const counts = new Map<string, number>();
  for (const [anchor] of references.matchAll(NOTE_ANCHOR)) counts.set(anchor, (counts.get(anchor) ?? 0) + 1);
  const segments: string[] = [];
  let last = bodyStart;
  for (const match of text.matchAll(NOTE_ANCHOR)) {
    const [anchor] = match;
    const start = match.index!;
    if (start < bodyStart) continue;
    const end = start + anchor.length;
    const before = text.slice(Math.max(0, start - 11), start);
    const named = format === "html"
      ? counts.get(anchor) === 1 && before.endsWith(' id="') && text[end] === '"'
      : counts.get(anchor) === 2 && /\\bkmk(?:start|end) $/u.test(before) && text[end] === "}";
    if (!named) continue;
    segments.push(text.slice(last, start));
    last = end;
  }
  segments.push(text.slice(last));
  const payload = versionMatch ? [format, "epicV", segments] : [format, segments];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function decodeCharacterReferences(text: string): string {
  return text.replace(/&#(?:[xX]([0-9A-Fa-f]{1,6})|([0-9]{1,7}));/gu, (whole, hex: string | undefined, decimal: string | undefined) => {
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(decimal!, 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The stamps' value positions, in document order; null when the document is outside the strict shape. */
function findStamps(text: string): Blank[] | null {
  const open: string[] = [];
  const paths: string[] = [];
  const blanks: Blank[] = [];
  const state: { rooted: boolean; generated?: string } = { rooted: false };
  for (const match of text.matchAll(TOKEN)) {
    const [token, closing, opening, attributeText = "", selfClosing] = match;
    if (closing !== undefined) {
      if (open.pop() !== closing) return null;
      paths.pop();
      continue;
    }
    if (opening === undefined) {
      if (token === "<") return null;
      continue;
    }
    const attributes = readAttributes(attributeText, match.index + 1 + opening.length);
    if (!attributes || !admitsElement(opening, attributes, open.length, state.rooted)) return null;
    state.rooted = true;
    const parent = paths.at(-1);
    const elementPath = open.length === 0 ? opening : parent && open.length < STAMP_DEPTH ? `${parent}/${opening}` : "";
    const blank = stampAt(elementPath, attributes, state);
    if (blank) blanks.push(blank);
    if (!selfClosing) {
      open.push(opening);
      paths.push(elementPath);
    }
  }
  return open.length === 0 && state.rooted ? blanks : null;
}

function stampAt(elementPath: string, attributes: Map<string, Attribute>, state: { generated?: string }): Blank | undefined {
  const stamp = STAMPS.get(elementPath);
  const stamped = stamp ? attributes.get(stamp.attribute) : undefined;
  if (!stamp || !stamped || !isStamp(stamp, stamped.value, attributes, state.generated)) return undefined;
  if (stamp.evidence === "generated") state.generated = stamped.value;
  const identifier = stamp.evidence === "identifier" ? "searched" : stamp.evidence === "uuid" ? "counted" : undefined;
  return { start: stamped.start, end: stamped.start + stamped.value.length, ...(identifier ? { identifier } : {}) };
}

function readAttributes(text: string, offset: number): Map<string, Attribute> | null {
  const attributes = new Map<string, Attribute>();
  for (const match of text.matchAll(ATTRIBUTE)) {
    const [whole, name, doubleQuoted, singleQuoted] = match;
    const value = doubleQuoted ?? singleQuoted ?? "";
    if (attributes.has(name!)) return null;
    attributes.set(name!, { value, start: offset + match.index + whole.length - 1 - value.length });
  }
  return attributes;
}

// One HL7 v3 root, and no element below it changes the default namespace.
function admitsElement(name: string, attributes: Map<string, Attribute>, depth: number, rooted: boolean): boolean {
  if (depth > 0) return !attributes.has("xmlns");
  return !rooted && name === "ClinicalDocument" && attributes.get("xmlns")?.value === NAMESPACE;
}

function isStamp(stamp: Stamp, value: string, attributes: Map<string, Attribute>, generated: string | undefined): boolean {
  switch (stamp.evidence) {
    case "identifier": return IDENTIFIER.test(value) && !attributes.has("extension");
    case "uuid": return UUID.test(value) && !attributes.has("extension");
    case "version": return VERSION.test(value);
    case "generated": return TIMESTAMP.test(value);
    case "generatedCopy": return generated !== undefined && (value === generated || stampedAfter(value, generated));
    case "generatedDate": return generated !== undefined && /^[0-9]{8}$/u.test(value) && generated.startsWith(value);
  }
}

/** Whether a whole-second time, in the generation time's own offset or lack of one, falls up to a minute after it. */
function stampedAfter(value: string, generated: string): boolean {
  const [later, earlier] = [WHOLE_SECOND.exec(value), WHOLE_SECOND.exec(generated)];
  if (!later || !earlier || later[7] !== earlier[7]) return false;
  const at = (parts: RegExpExecArray) => Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]), Number(parts[4]), Number(parts[5]), Number(parts[6]));
  const delay = at(later) - at(earlier);
  return delay > 0 && delay <= MAX_STAMP_DELAY_MS;
}
