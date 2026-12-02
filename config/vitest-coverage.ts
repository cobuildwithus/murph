export function createMurphVitestCoverage(input: {
  include: string[];
  exclude?: string[];
}) {
  return {
    provider: "v8" as const,
    reporter: ["text", "lcov"] as string[],
    reportsDirectory: "./coverage",
    include: [...input.include],
    exclude: [
      "coverage/**",
      "dist/**",
      ...(input.exclude ?? []),
      "**/*.d.ts",
    ],
    reportOnFailure: true,
  };
}
