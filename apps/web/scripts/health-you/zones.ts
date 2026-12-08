/** Rebuild `factor-zones.json`: where the engine starts to charge for a reading whose target is one value. */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { probeZones } from "../../src/lib/health-you/factor-zone-probe";

const file = probeZones();
// One line for each sex keeps a regenerated file easy to read in a diff.
const keys = Object.entries(file.keys).map(([key, zone]) =>
  `    ${JSON.stringify(key)}: {\n      "span": ${JSON.stringify(zone.span)},${zone.stepped ? '\n      "stepped": true,' : ""}\n      "1": ${JSON.stringify(zone[1])},\n      "2": ${JSON.stringify(zone[2])}\n    }`);
writeFileSync(fileURLToPath(new URL("../../src/lib/health-you/factor-zones.json", import.meta.url)),
  `{\n  "model": ${JSON.stringify(file.model)},\n  "years": ${JSON.stringify(file.years)},\n  "ages": ${JSON.stringify(file.ages)},\n  "keys": {\n${keys.join(",\n")}\n  }\n}\n`);
