import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, expect as browserExpect, type Browser } from "@playwright/test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { HostedFamilyStartButton } from "../src/components/settings/hosted-family-start-button";
import {
  buildSanitizedBrowserEnvironmentForTest,
  clickHydratedMurphControl,
  HostedBillingBrowserDriver,
} from "./support/hosted-billing-browser-driver";

const enabled = process.env.MURPH_E2E_BILLING_BROWSER_SMOKE === "1";

describe.runIf(enabled)("billing control hydration in real Chromium", () => {
  let browser: Browser;
  let clientScript: string;

  beforeAll(async () => {
    const appRoot = fileURLToPath(new URL("..", import.meta.url));
    const result = await build({
      configFile: false,
      envFile: false,
      oxc: { jsx: { runtime: "automatic", development: false } },
      root: appRoot,
      logLevel: "error",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      resolve: { alias: { "@": appRoot } },
      build: {
        write: false,
        minify: false,
        lib: {
          entry: fileURLToPath(new URL("./fixtures/billing-browser-hydration.tsx", import.meta.url)),
          formats: ["iife"],
          name: "BillingHydrationFixture",
        },
      },
    });
    const output = Array.isArray(result) ? result[0] : result;
    if (!output || !("output" in output)) {
      throw new Error("Billing browser fixture did not build.");
    }
    const chunk = output.output.find((entry) => entry.type === "chunk");
    if (!chunk) {
      throw new Error("Billing browser fixture has no JavaScript chunk.");
    }
    clientScript = chunk.code;
    browser = await chromium.launch({
      env: buildSanitizedBrowserEnvironmentForTest(process.env),
      headless: true,
    });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it.each([false, true])("clicks the real Family control exactly once after hydration (replacement=%s)", async (replace) => {
    const context = await browser.newContext();
    let releasePoll!: () => void;
    const pollReleased = new Promise<void>((resolve) => { releasePoll = resolve; });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.setContent(serverMarkup(replace));
      await page.addScriptTag({ content: clientScript });
      const control = page.getByRole("button", { exact: true, name: "Start your own Family plan" });
      const original = await control.elementHandle();
      expect(original).not.toBeNull();

      // Hold only the first real DOM sample so hydration is guaranteed to
      // occur after polling has begun. Neither React props nor clicks are faked.
      let markSampled!: () => void;
      const sampled = new Promise<void>((resolve) => { markSampled = resolve; });
      const evaluateAll = control.evaluateAll.bind(control);
      vi.spyOn(control, "evaluateAll").mockImplementationOnce(async (...args) => {
        const result = await evaluateAll(...args);
        expect(result).toBe(false);
        markSampled();
        await pollReleased;
        return result;
      });
      const click = clickHydratedMurphControl(5_000, control);
      void click.catch(() => undefined);
      await Promise.race([sampled, click]);
      await browserExpect(page.locator("#root")).not.toHaveAttribute("data-click-count");
      await page.locator("#root").dispatchEvent("hydrate-billing-control");
      expect(errors).toEqual([]);
      if (replace) {
        await browserExpect(page.locator("#root")).toHaveAttribute("data-recovered", "true");
      }
      releasePoll();
      try {
        await click;
      } catch (error) {
        expect(errors).toEqual([]);
        throw error;
      }

      expect(await original?.evaluate((element) => element.isConnected)).toBe(!replace);
      await browserExpect(page.getByRole("dialog")).toBeVisible();
      await browserExpect(page.getByRole("heading", { name: "Start your own Family plan?" })).toBeVisible();
      await browserExpect(page.locator("#root")).toHaveAttribute("data-click-count", "1");
      await original?.dispose();
    } finally {
      releasePoll();
      await context.close();
    }
  });

  it("fails within its configured timeout without clicking a control that never hydrates", async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.setContent(serverMarkup(false));
      await page.addScriptTag({ content: clientScript });
      await expect(clickHydratedMurphControl(250, page.getByRole("button", {
        exact: true,
        name: "Start your own Family plan",
      }))).rejects.toThrow("Timeout 250ms exceeded");
      await browserExpect(page.locator("#root")).not.toHaveAttribute("data-click-count");
      await browserExpect(page.getByRole("dialog")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  it("opens the keyboard-accessible card method and checks its framed inputs without submitting", async () => {
    const context = await browser.newContext();
    const scratch = await mkdtemp(join(tmpdir(), "billing-browser-"));
    try {
      const page = await context.newPage();
      await page.route("**/*", (route) => route.fulfill({
        contentType: "text/html",
        body: new URL(route.request().url()).hostname === "js.stripe.com"
          ? '<input autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc">'
          : `<form onsubmit="event.preventDefault(); this.dataset.submitted = 'yes'">
              <button type="button" aria-label="Pay with card" style="width:0;height:0;padding:0;border:0"
                onclick="this.dataset.opens = Number(this.dataset.opens || 0) + 1; this.nextElementSibling.src = 'https://js.stripe.com/fields'"></button>
              <iframe></iframe>
              <button type="submit">Subscribe</button>
            </form>`,
      }));
      await page.goto("https://checkout.stripe.com/synthetic");
      const method = page.getByRole("button", { name: "Pay with card" });
      expect(await method.isVisible()).toBe(false);
      const driver = new HostedBillingBrowserDriver({
        diagnosticsPath: join(scratch, "redacted.json"),
        runId: "synthetic-card-selection",
        timeoutMs: 3_000,
        webBaseUrl: "https://murph.example.invalid",
      });
      await driver.assertStripeCheckoutReady({ context, page, close: () => context.close() });
      await browserExpect(method).toHaveAttribute("data-opens", "1");
      await browserExpect(page.locator("form")).not.toHaveAttribute("data-submitted");
    } finally {
      await context.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("opens the collapsed Card row in the Stripe form frame and leaves Bank closed", async () => {
    const context = await browser.newContext();
    const scratch = await mkdtemp(join(tmpdir(), "billing-browser-"));
    try {
      const page = await context.newPage();
      // Checkout's shape when it offers Card and Bank: the form lives in a
      // js.stripe.com frame and card inputs appear only after Card opens.
      await page.route("**/*", (route) => route.fulfill({
        contentType: "text/html",
        body: new URL(route.request().url()).hostname === "js.stripe.com"
          ? `<form onsubmit="event.preventDefault(); this.dataset.submitted = 'yes'">
              <div role="button" tabindex="0" aria-expanded="false"
                onkeydown="if (event.key === 'Enter') { this.dataset.opens = Number(this.dataset.opens || 0) + 1; this.nextElementSibling.hidden = false; }"
              >Card<span aria-hidden="true"> Visa Mastercard</span></div>
              <div hidden><input autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc"></div>
              <div role="button" tabindex="0" aria-expanded="false" onkeydown="this.dataset.opens = 'yes'">Bank</div>
              <button type="submit">Subscribe</button>
            </form>`
          : '<iframe src="https://js.stripe.com/v3/elements-inner-synthetic.html"></iframe>',
      }));
      await page.goto("https://checkout.stripe.com/synthetic");
      const driver = new HostedBillingBrowserDriver({
        diagnosticsPath: join(scratch, "redacted.json"),
        runId: "synthetic-card-row",
        timeoutMs: 3_000,
        webBaseUrl: "https://murph.example.invalid",
      });
      await driver.assertStripeCheckoutReady({ context, page, close: () => context.close() });
      const form = page.frameLocator("iframe");
      await browserExpect(form.getByRole("button", { name: "Card", exact: true }))
        .toHaveAttribute("data-opens", "1");
      await browserExpect(form.getByRole("button", { name: "Bank", exact: true }))
        .not.toHaveAttribute("data-opens");
      await browserExpect(form.locator("form")).not.toHaveAttribute("data-submitted");
    } finally {
      await context.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.each([false, true])("rechecks current Checkout frames after detachment without accepting missing fields (missing=%s)", async (missing) => {
    const context = await browser.newContext();
    const scratch = await mkdtemp(join(tmpdir(), "billing-browser-"));
    try {
      const page = await context.newPage();
      await page.route("**/*", (route) => route.fulfill({
        contentType: "text/html",
        body: '<input name="cardNumber"><input name="cardExpiry">'
          + (missing ? "" : '<input name="cardCvc">')
          + '<button>Subscribe</button><iframe srcdoc="<p>Loading</p>"></iframe>',
      }));
      await page.goto("https://checkout.stripe.com/synthetic");
      const frames = page.frames();
      const detached = frames.find((frame) => frame !== page.mainFrame());
      expect(detached).toBeDefined();
      await page.locator("iframe").evaluate((element) => element.remove());
      expect(detached!.isDetached()).toBe(true);
      // Reproduce removal after page.frames() takes its snapshot but before
      // the driver counts inputs in that frame. All DOM operations stay real.
      vi.spyOn(page, "frames").mockReturnValueOnce([detached!, page.mainFrame()]);
      const driver = new HostedBillingBrowserDriver({
        diagnosticsPath: join(scratch, "redacted.json"),
        runId: "synthetic-frame-replacement",
        timeoutMs: 500,
        webBaseUrl: "https://murph.example.invalid",
      });
      const ready = driver.assertStripeCheckoutReady({
        context,
        page,
        close: () => context.close(),
      });
      if (missing) {
        await expect(ready).rejects.toThrow("Stripe Checkout did not expose its required card fields.");
      } else {
        await expect(ready).resolves.toBeUndefined();
      }
    } finally {
      await context.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

function serverMarkup(replace: boolean): string {
  const content = renderToString(createElement("div", null, createElement(HostedFamilyStartButton, {
    label: "Start your own Family plan",
    ownershipConfirmation: true,
  })));
  return `<div id="root" data-replace="${replace}">${content}</div>`;
}
