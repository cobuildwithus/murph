/** Parsed source pages one planning pass reads for one job, so each page is read once. */
export type ClinicalPageReads<T> = Map<string, Promise<T>>;

/**
 * The pass's read of a page, starting it on first use. A failed read is not
 * kept, so the page's next reader reads it again.
 */
export function readPageOnce<T>(reads: ClinicalPageReads<T> | undefined, key: string, read: () => Promise<T>): Promise<T> {
  const cached = reads?.get(key);
  if (cached) return cached;
  const pending = read();
  if (!reads) return pending;
  reads.set(key, pending);
  pending.catch(() => { if (reads.get(key) === pending) reads.delete(key); });
  return pending;
}
