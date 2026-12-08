import {
  act,
  createElement,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostedOnboardingApiError } from "@/src/components/hosted-onboarding/client-api";
import type { ClinicalDoctorSearchResultContract } from "@/src/lib/clinical-records/client-contracts";
import { renderClientComponent } from "./render-client-component";

const mocks = vi.hoisted(() => ({
  requestHostedOnboardingJson: vi.fn(),
}));

vi.mock("@/src/components/hosted-onboarding/client-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/components/hosted-onboarding/client-api")>();
  return { ...actual, requestHostedOnboardingJson: mocks.requestHostedOnboardingJson };
});
vi.mock("@/src/components/ui/button", () => ({
  Button: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => createElement("button", props, children),
  buttonVariants: () => "button",
}));
vi.mock("@/src/components/ui/input", () => ({
  Input: (props: InputHTMLAttributes<HTMLInputElement> & { inputSize?: string }) => {
    const rest = { ...props };
    delete rest.inputSize;
    return createElement("input", rest);
  },
}));
vi.mock("@/src/components/ui/spinner", () => ({
  Spinner: () => createElement("span", null, "Loading"),
}));
vi.mock("@/src/components/ui/skeleton", () => ({
  Skeleton: (props: Record<string, unknown>) => createElement("div", props),
}));
vi.mock("@/src/components/ui/avatar", () => ({
  Avatar: ({ children, ...props }: { children?: ReactNode }) => createElement("span", props, children),
  AvatarFallback: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  AvatarImage: () => null,
}));

function makeDoctor(overrides: Partial<ClinicalDoctorSearchResultContract> = {}): ClinicalDoctorSearchResultContract {
  return {
    id: "cms-1000000001-0",
    source: "cms",
    officeRequestedAt: null,
    npi: "1000000001",
    displayName: "Dr. Marin Vale",
    credentials: "MD",
    primarySpecialty: "Internal Medicine",
    practiceName: "Harborview Primary Care",
    street: ["100 Beacon St"],
    city: "Sampleton",
    state: "MA",
    postalCode: "02108",
    approximateDistanceMiles: 2,
    status: "matched",
    portals: [{
      id: "epic-sample-health",
      name: "Sample Health System",
      place: "Sampleton, MA",
      logoPath: null,
      sourceSystem: "epic-fhir",
      possiblyIncludedThrough: null,
      matchBasis: "cms_address",
      confidence: "high",
    }],
    ...overrides,
  };
}

let cleanup: (() => Promise<void>) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requestHostedOnboardingJson.mockReset();
});

afterEach(async () => {
  if (cleanup) {
    await cleanup();
    cleanup = null;
  }
  vi.useRealTimers();
});

type RenderedWindow = Awaited<ReturnType<typeof renderClientComponent>>["window"];

function setInput(window: RenderedWindow, input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

async function submitSearch(rendered: Awaited<ReturnType<typeof renderClientComponent>>) {
  const form = rendered.container.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new rendered.window.Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

async function clickByText(rendered: Awaited<ReturnType<typeof renderClientComponent>>, text: string) {
  const button = [...rendered.container.querySelectorAll("button")].find((node) => node.textContent?.includes(text));
  expect(button, `Expected button containing "${text}"`).toBeTruthy();
  await act(async () => {
    button!.click();
    await Promise.resolve();
  });
}

describe("Doctor name search Web UI journeys", () => {
  it("shows instant doctor matches, confirms portal mapping with a clean Continue CTA, and starts OAuth", async () => {
    const { ProviderSearch } = await import("../app/records/connect/records-connect-client");
    const rendered = await renderClientComponent(createElement(ProviderSearch, {
      intentClaim: "cr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      onConsentRequired: () => {},
    }));
    cleanup = rendered.cleanup;
    const assign = vi.fn();
    Object.defineProperty(rendered.window, "location", { value: { assign, href: "https://app.example.test/records/connect" }, writable: true });

    mocks.requestHostedOnboardingJson.mockResolvedValueOnce({
      ok: true,
      directoryVersion: "v2",
      providers: [],
      doctors: [
        makeDoctor(),
        makeDoctor({
          id: "cms-1000000002-0",
          npi: "1000000002",
          credentials: "DO",
          primarySpecialty: "Family Medicine",
          city: "Denver",
          state: "CO",
          portals: [{
            id: "epic-denver-health",
            name: "Mountain Health",
            place: "Denver, CO",
            logoPath: null,
            sourceSystem: "epic-fhir",
            possiblyIncludedThrough: null,
            matchBasis: "cms_org_name",
            confidence: "high",
          }],
        }),
      ],
    });

    const input = rendered.container.querySelector<HTMLInputElement>('input[name="provider-search"]')!;
    await act(async () => { setInput(rendered.window, input, "marin vale"); });
    await submitSearch(rendered);

    expect(rendered.container.textContent).toContain("Doctors · 2");
    expect(rendered.container.textContent).toContain("Dr. Marin Vale, MD");
    expect(rendered.container.textContent).toContain("Connects via Sample Health System");
    expect(rendered.container.textContent).toContain("Connects via Mountain Health");

    await clickByText(rendered, "Sample Health System");

    expect(rendered.container.textContent).toContain("Records connect through");
    expect(rendered.container.textContent).toContain("Next, you'll sign in on their portal.");
    const continueBtn = [...rendered.container.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Continue");
    expect(continueBtn).toBeTruthy();
    expect(rendered.container.textContent).toContain("Search clinic name");

    mocks.requestHostedOnboardingJson.mockResolvedValueOnce({
      ok: true,
      authorizationUrl: "https://portal.example.test/authorize",
      expiresAt: "2026-12-01T23:30:00.000Z",
    });

    await act(async () => { continueBtn!.click(); await Promise.resolve(); });
    expect(mocks.requestHostedOnboardingJson).toHaveBeenLastCalledWith(expect.objectContaining({
      method: "POST",
      url: "/api/clinical-records/connect-intents/start",
      payload: { claim: "cr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", providerDirectoryEntryId: "epic-sample-health" },
    }));
    expect(assign).toHaveBeenCalledWith("https://portal.example.test/authorize");
  });

  it("shows online lookup loading state and Found online match with verification cue", async () => {
    const { ProviderSearch } = await import("../app/records/connect/records-connect-client");
    const rendered = await renderClientComponent(createElement(ProviderSearch, {
      intentClaim: "cr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      onConsentRequired: () => {},
    }));
    cleanup = rendered.cleanup;

    mocks.requestHostedOnboardingJson.mockResolvedValueOnce({
      ok: true,
      directoryVersion: "v2",
      providers: [],
      doctors: [],
    });

    const input = rendered.container.querySelector<HTMLInputElement>('input[name="provider-search"]')!;
    await act(async () => { setInput(rendered.window, input, "marin vale"); });
    await submitSearch(rendered);

    let resolveLookup!: (value: unknown) => void;
    mocks.requestHostedOnboardingJson.mockImplementationOnce(() => new Promise((resolve) => { resolveLookup = resolve; }));

    await clickByText(rendered, "Search online for");
    expect(rendered.container.textContent).toContain("Searching online…");

    await act(async () => {
      resolveLookup({
        ok: true,
        status: "matched",
        fallback: "web",
        doctors: [makeDoctor({
          id: "web-111111111111111111111111",
          source: "web_lookup",
          npi: null,
          credentials: null,
          primarySpecialty: "Pediatrics",
          portals: [{
            id: "epic-city-health",
            name: "City Medical Center",
            place: "Brooklyn, NY",
            logoPath: null,
            sourceSystem: "epic-fhir",
            possiblyIncludedThrough: null,
            matchBasis: "web_org_name",
            confidence: "medium",
          }],
        })],
      });
      await Promise.resolve();
    });

    expect(rendered.container.textContent).toContain("Found online");
    expect(rendered.container.textContent).toContain("Likely connects via City Medical Center");

    await clickByText(rendered, "City Medical Center");
    expect(rendered.container.textContent).toContain("Make sure this is your portal");
  });

  it("supports Request this office with retry on failure and switches to disabled Requested state on success", async () => {
    const { ProviderSearch } = await import("../app/records/connect/records-connect-client");
    const rendered = await renderClientComponent(createElement(ProviderSearch, {
      intentClaim: "cr_cccccccccccccccccccccccccccccccc",
      onConsentRequired: () => {},
    }));
    cleanup = rendered.cleanup;

    const unsupported = makeDoctor({
      id: "cms-1000000003-0",
      practiceName: "Cedar Creek Family Practice",
      status: "unsupported_office",
      portals: [],
    });

    mocks.requestHostedOnboardingJson.mockResolvedValueOnce({
      ok: true,
      directoryVersion: "v2",
      providers: [],
      doctors: [unsupported],
    });

    const input = rendered.container.querySelector<HTMLInputElement>('input[name="provider-search"]')!;
    await act(async () => { setInput(rendered.window, input, "marin vale"); });
    await submitSearch(rendered);
    await clickByText(rendered, "Cedar Creek Family Practice");

    expect(rendered.container.textContent).toContain("Murph can't connect to Cedar Creek Family Practice yet.");
    expect(rendered.container.textContent).toContain("Request this office");

    // Failed tap must keep button tappable
    mocks.requestHostedOnboardingJson.mockRejectedValueOnce(new HostedOnboardingApiError({
      code: "SERVICE_UNAVAILABLE",
      message: "Try again in a moment.",
      retryable: true,
    }));
    await clickByText(rendered, "Request this office");
    expect(rendered.container.textContent).toContain("Try again in a moment.");
    const retryBtn = [...rendered.container.querySelectorAll("button")].find((b) => b.textContent?.includes("Request this office"));
    expect(retryBtn?.disabled).toBe(false);

    // Succeeding tap switches to disabled Requested state
    mocks.requestHostedOnboardingJson.mockResolvedValueOnce({
      ok: true,
      requestId: "cor_123",
      alreadyRequested: false,
      requestedAt: "2026-12-01T23:00:00.000Z",
    });
    await clickByText(rendered, "Request this office");
    expect(rendered.container.textContent).toContain("Got it. We'll work on connecting Cedar Creek Family Practice.");
    expect(rendered.container.textContent).toContain("Requested today");
    const requestedBtn = [...rendered.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Requested");
    expect(requestedBtn?.disabled).toBe(true);
  });

  it("opens directly in Requested state when officeRequestedAt is already hydrated from the backend", async () => {
    const { ProviderSearch } = await import("../app/records/connect/records-connect-client");
    const rendered = await renderClientComponent(createElement(ProviderSearch, {
      intentClaim: "cr_dddddddddddddddddddddddddddddddd",
      onConsentRequired: () => {},
    }));
    cleanup = rendered.cleanup;

    mocks.requestHostedOnboardingJson.mockResolvedValueOnce({
      ok: true,
      directoryVersion: "v2",
      providers: [],
      doctors: [makeDoctor({
        id: "cms-1000000004-0",
        practiceName: "Oakridge Clinic",
        status: "unsupported_office",
        officeRequestedAt: "2026-12-01T21:00:00.000Z",
        portals: [],
      })],
    });

    const input = rendered.container.querySelector<HTMLInputElement>('input[name="provider-search"]')!;
    await act(async () => { setInput(rendered.window, input, "marin vale"); });
    await submitSearch(rendered);
    await clickByText(rendered, "Oakridge Clinic");

    expect(rendered.container.textContent).toContain("Got it. We'll work on connecting Oakridge Clinic.");
    const requestedBtn = [...rendered.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Requested");
    expect(requestedBtn?.disabled).toBe(true);
  });

  it("exposes restart recovery after a failed doctor connection and preserves error on return", async () => {
    const { ProviderSearch } = await import("../app/records/connect/records-connect-client");
    const rendered = await renderClientComponent(createElement(ProviderSearch, {
      intentClaim: "cr_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      onConsentRequired: () => {},
    }));
    cleanup = rendered.cleanup;

    mocks.requestHostedOnboardingJson.mockResolvedValueOnce({
      ok: true, directoryVersion: "v2", providers: [], doctors: [makeDoctor()],
    });
    const input = rendered.container.querySelector<HTMLInputElement>('input[name="provider-search"]')!;
    await act(async () => { setInput(rendered.window, input, "marin vale"); });
    await submitSearch(rendered);
    await clickByText(rendered, "Sample Health System");

    mocks.requestHostedOnboardingJson.mockRejectedValueOnce(new Error("boom"));
    await clickByText(rendered, "Continue");
    expect(rendered.container.textContent).toContain("Start a new connection");

    await clickByText(rendered, "Back to results");
    expect(rendered.container.textContent).toContain("Start a new connection");
  });

  it("clears webLookupPending when normal search supersedes online lookup and ignores late office responses after leaving", async () => {
    const { ProviderSearch } = await import("../app/records/connect/records-connect-client");
    const rendered = await renderClientComponent(createElement(ProviderSearch, {
      intentClaim: "cr_ffffffffffffffffffffffffffffffff",
      onConsentRequired: () => {},
    }));
    cleanup = rendered.cleanup;

    mocks.requestHostedOnboardingJson.mockResolvedValueOnce({
      ok: true, directoryVersion: "v2", providers: [], doctors: [],
    });
    const input = rendered.container.querySelector<HTMLInputElement>('input[name="provider-search"]')!;
    await act(async () => { setInput(rendered.window, input, "marin vale"); });
    await submitSearch(rendered);

    let resolveLookup!: (value: unknown) => void;
    mocks.requestHostedOnboardingJson.mockImplementationOnce(() => new Promise((resolve) => { resolveLookup = resolve; }));
    await clickByText(rendered, "Search online for");
    expect(rendered.container.textContent).toContain("Searching online…");

    const unsupported = makeDoctor({ id: "cms-late-1", practiceName: "Oak Clinic", status: "unsupported_office", portals: [] });
    mocks.requestHostedOnboardingJson.mockResolvedValueOnce({
      ok: true, directoryVersion: "v2", providers: [], doctors: [unsupported],
    });
    await submitSearch(rendered);
    expect(rendered.container.textContent).not.toContain("Searching online…");
    resolveLookup({ ok: true, status: "not_found", fallback: "web", doctors: [] });

    await clickByText(rendered, "Oak Clinic");
    let resolveOffice!: (value: unknown) => void;
    mocks.requestHostedOnboardingJson.mockImplementationOnce(() => new Promise((resolve) => { resolveOffice = resolve; }));
    await clickByText(rendered, "Request this office");
    await clickByText(rendered, "Or try searching a hospital you've visited");
    expect(rendered.container.textContent).toContain("Find your doctor or hospital.");

    await act(async () => {
      resolveOffice({ ok: true, requestId: "cor_late", alreadyRequested: false, requestedAt: "2026-12-01T23:05:00.000Z" });
      await Promise.resolve();
    });
    // Late response must not reopen the dismissed unsupported office view
    expect(rendered.container.textContent).toContain("Find your doctor or hospital.");
  });
});
