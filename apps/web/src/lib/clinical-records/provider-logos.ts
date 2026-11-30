import wideLogos from "./provider-logos.json";
import squareLogos from "./provider-logos-square.json";
import brandLogos from "./provider-logos-context-dev.json";
import { directoryDisplayKey } from "./provider-display";

// The app draws a square tile, so it gets the square mark when one exists.
// Verified brand icons come next. The wide wordmarks were made for the web
// pages and are the fallback.
const entryLogos: Record<string, string>[] = [squareLogos, brandLogos.entries];
const practiceLogos: Record<string, readonly string[]> = brandLogos.practices;
const logoPath = /^\/clinical-provider-logos\/[a-f0-9]{24}\.png$/u;

function usable(value: unknown): value is string {
  return typeof value === "string" && logoPath.test(value);
}

/**
 * The static logo for a directory entry. An athenahealth portal publishes many
 * practices, so its verified brand logo shows only beside a name that carries
 * that brand: another practice on the same portal keeps its letter tile.
 */
export function clinicalLogoPath(id: string, name?: string): string | undefined {
  for (const logos of entryLogos) {
    const value = logos[id];
    if (usable(value)) return value;
  }
  const practice = practiceLogos[id];
  if (practice && name && usable(practice[1])) {
    const brand = practice[0]!;
    if (` ${directoryDisplayKey(name)} `.includes(` ${brand} `)) return practice[1];
  }
  const wide = (wideLogos as Record<string, string>)[id];
  return usable(wide) ? wide : undefined;
}
