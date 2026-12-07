/**
 * One staged upload from the app: a meal photo, or a file the member sends
 * Murph. Web's request body limit is 4.5 MB, so the shared staging cap is 4 MiB.
 */
export const COMPANION_FILE_MAX_BYTES = 4 * 1024 * 1024;

const COMPANION_FILE_EXTENSIONS = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
} as const;

export type CompanionFileType = keyof typeof COMPANION_FILE_EXTENSIONS;

/** PDF readers accept a header anywhere in the first 1024 bytes. */
const PDF_HEADER_WINDOW = 1024;

/** Metadata for staged bytes; the bytes stay in encrypted staging. */
export interface HostedCompanionFile {
  byteLength: number;
  contentType: CompanionFileType;
  sha256: string;
  stagingKey: string;
}

export function isCompanionFileType(value: unknown): value is CompanionFileType {
  return typeof value === "string" && Object.hasOwn(COMPANION_FILE_EXTENSIONS, value);
}

/** The name Murph sees for an app upload, such as `upload.pdf`. */
export function companionFileName(contentType: CompanionFileType): string {
  return `upload.${COMPANION_FILE_EXTENSIONS[contentType]}`;
}

/** The file's type from its bytes alone; a declared content type is never trusted. */
export function sniffCompanionFileType(bytes: Uint8Array): CompanionFileType | null {
  const ascii = (offset: number, size: number) =>
    String.fromCharCode(...bytes.subarray(offset, offset + size));
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n" && ascii(12, 4) === "IHDR") return "image/png";
  const pdfHeader = ascii(0, PDF_HEADER_WINDOW + 8).search(/%PDF-\d\.\d/u);
  if (pdfHeader >= 0 && pdfHeader < PDF_HEADER_WINDOW) return "application/pdf";
  return null;
}
