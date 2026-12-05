import { isGameTextRefused } from "../game/moderation";
import { normalizeTask } from "../game/progress/infer";

/** Keep preview and accepted terms on the same normalized lookup and provider input. */
export function cleanTimeTask(raw: string): string | null {
  if (raw.length > 200 || /[\n\v\f\r\u0085\u2028\u2029]/u.test(raw)) return null;
  const text = normalizeTask(raw.replace(/[\p{Cc}\p{Cf}]/gu, ""));
  return text.length <= 200 && /\p{L}/u.test(text) && !isGameTextRefused("task", text) ? text : null;
}
