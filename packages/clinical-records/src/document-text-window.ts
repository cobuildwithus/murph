const WINDOW_CHARACTERS = 12_000;
// Overlap retains statements crossing a window; canonical fact keys dedupe it.
const WINDOW_STRIDE = 11_000;

/** Extracted text past this many UTF-8 bytes is held, not read in windows. */
export const CLINICAL_TEXT_DOCUMENT_MAX_BYTES = 600_000;

/** Clinical documents read as text rather than rendered pages. */
export function isClinicalTextMediaType(mediaType: string): boolean {
  const type = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return ["text/plain", "text/html", "application/xhtml+xml", "application/xml", "text/xml", "application/rtf", "text/rtf", "application/x-rtf"].includes(type)
    || type.endsWith("+xml");
}

/** Images or objects in a text document's file, which its extracted text does not show. */
export function hasClinicalEmbeddedMedia(bytes: Uint8Array): boolean {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return /\\(?:pict|object)\b/u.test(file.toString("latin1")) || /<(?:img|svg|object)\b/iu.test(file.toString("utf8"));
}

/**
 * One bounded model assignment of a text document's extracted text. Both the
 * extractor and the extraction cache cut windows here, so a window's text is
 * exactly what its extraction read.
 */
export function clinicalDocumentTextWindow(text: string, page: number): { text: string; totalPages: number } {
  const characters = Array.from(text);
  const totalPages = Math.max(1, Math.ceil((characters.length - WINDOW_CHARACTERS) / WINDOW_STRIDE) + 1);
  const start = (page - 1) * WINDOW_STRIDE;
  return { text: characters.slice(start, start + WINDOW_CHARACTERS).join(""), totalPages };
}
