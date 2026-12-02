import { pathToFileURL } from "node:url";

// Node has already applied the parent's heap limit. Next 16.5 forwards both
// execArgv and NODE_OPTIONS to compiler forks, so keep their budget in the
// environment and leave the parent's limit out of execArgv.
const [, , workerNodeOptions, nextBin, ...args] = process.argv;
if (!workerNodeOptions || !nextBin) {
  throw new Error("Expected worker Node options and the Next CLI path.");
}
process.env.NODE_OPTIONS = workerNodeOptions;
process.argv = [process.execPath, nextBin, ...args];
await import(pathToFileURL(nextBin).href);
