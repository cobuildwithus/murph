import { createMurphPackageVitestConfig } from "../../config/vitest-package.js";
import { createCliCoverage } from "./vitest.workspace.ts";

export default createMurphPackageVitestConfig({
  configUrl: import.meta.url,
  name: "cli",
  coverage: createCliCoverage("src"),
});
