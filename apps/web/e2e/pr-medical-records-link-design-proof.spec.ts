import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";

const STATES = {
  place: "Connect Brindle Falls Pediatrics in Murph.",
  plain: "Connect your medical records in Murph.",
  "preview-place": "Brindle Falls Pediatrics",
  "preview-plain": "From your doctor or hospital.",
} as const;

for (const width of [390, 1280]) {
  test(`medical records link at ${width}px`, async ({ page, request }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/*", (route) => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
    await page.goto("/screenshots/health#medical-records-link", { waitUntil: "load" });
    await page.evaluate(async () => { await document.fonts.ready; await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))); });
    const study = page.locator('[data-design-study="medical-records-link"]');
    for (const [state, text] of Object.entries(STATES)) {
      const surface = study.locator(`[data-design-state="${state}"]`);
      await expect(surface).toContainText(text);
      expect(await surface.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    }
    // The real page and card for a link that names no known place.
    await page.goto("/connect/medical-records?provider=epic-not-listed", { waitUntil: "load" });
    await expect(page.locator("h1")).toHaveText("Connect your medical records in Murph.");
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", /\/connect\/medical-records\/card$/u);
    const card = await request.get("/connect/medical-records/card?provider=epic-not-listed");
    expect(card.headers()["content-type"]).toBe("image/png");
    const output = process.env.DESIGN_PROOF_OUTPUT_DIR;
    if (!output) return;
    await mkdir(output, { recursive: true });
    const style = "nextjs-portal { visibility: hidden; }";
    await page.screenshot({ path: path.join(output, `medical-records-link-page-${width}.png`), style });
    await writeFile(path.join(output, "medical-records-link-card-plain.png"), await card.body());
    await page.goto("/screenshots/health#medical-records-link", { waitUntil: "load" });
    await page.evaluate(async () => { await document.fonts.ready; });
    // The previews scale to their column once hydrated, away from the 0.3 server default.
    await expect(page.locator('[data-share-preview-frame="medical-records-link-preview-place"]')).not.toHaveAttribute("data-render-scale", "0.3000");
    await page.locator('[data-design-study="medical-records-link"]').screenshot({ path: path.join(output, `medical-records-link-study-${width}.png`), style });
  });
}
