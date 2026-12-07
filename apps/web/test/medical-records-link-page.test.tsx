import type { ComponentProps, ReactNode } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/image", () => ({
  default: (props: ComponentProps<"img"> & { priority?: boolean }) => {
    const { priority: _priority, ...img } = props;
    return createElement("img", img);
  },
}));
vi.mock("next/og", () => ({
  ImageResponse: class extends Response {
    constructor(element: ReactNode, options: ResponseInit) {
      super(renderToStaticMarkup(element), options);
    }
  },
}));
vi.mock("@/src/lib/clinical-records/provider-directory.v2.json", async () => {
  const { EPIC_ACQUISITION_POLICY, EPIC_ACQUISITION_POLICY_ID } = await import("@/src/lib/clinical-records/epic-policy");
  return { default: {
    schema: "murph.clinical-provider-directory.v2", version: "sample", sourceBundleSha256: "0".repeat(64),
    generatedAt: "2026-12-01T00:00:00.000Z", policies: [EPIC_ACQUISITION_POLICY],
    entries: [{
      // Spelled in capitals, as some directory names are; the link reads the way Murph's text does.
      id: "epic-harbor-valley", brandName: "HARBOR VALLEY HEALTH", aliases: [],
      fhirBaseUrl: "https://epic-harbor-valley.example.test/r4",
      policyId: EPIC_ACQUISITION_POLICY_ID, clientIdEnvironmentKey: "EPIC_SMART_CLIENT_ID",
      locations: [[null, "Cove", "ME", null, ["12 Pine Road"], [], [44.1, -70.2]]],
    }],
  } };
});

const { default: MedicalRecordsLinkPage, generateMetadata } = await import("@/app/connect/medical-records/page");
const { GET: card } = await import("@/app/connect/medical-records/card/route");

const props = (provider?: string | string[]) => ({ searchParams: Promise.resolve(provider === undefined ? {} : { provider }) });
const cardResponse = (query: string) => card(new Request(`https://www.withmurph.ai/connect/medical-records/card${query}`));
const cardText = async (query: string) =>
  (await (await cardResponse(query)).text()).replace(/<[^>]+>/gu, " ").replace(/&#x27;/gu, "'");

describe("the medical records link page", () => {
  it("previews the linked place with its own card", async () => {
    expect(await generateMetadata(props("epic-harbor-valley"))).toMatchObject({
      title: "Connect Harbor Valley Health to Murph",
      robots: { index: false, follow: false },
      referrer: "no-referrer",
      openGraph: { images: [{ url: "/connect/medical-records/card?provider=epic-harbor-valley", width: 1200, height: 630 }] },
      twitter: { images: [{ url: "/connect/medical-records/card?provider=epic-harbor-valley" }] },
    });
  });

  it.each([undefined, "epic-gone", "athena-0123456789abcdef0123", ["epic-harbor-valley", "epic-gone"], "../settings"])(
    "gives a link with no known place the plain card (%#)",
    async provider => {
      expect(await generateMetadata(props(provider))).toMatchObject({
        title: "Connect medical records | Murph",
        openGraph: { images: [{ url: "/connect/medical-records/card" }] },
      });
    },
  );

  it("draws the place big over the words, and the plain card without one", async () => {
    const place = await cardText("?provider=epic-harbor-valley");
    expect(place).toContain("Harbor Valley Health");
    expect(place).toContain("Connect your medical records.");
    expect(place).not.toContain("From your doctor or hospital.");
    const plain = await cardText("");
    expect(plain).not.toContain("Harbor Valley Health");
    expect(plain).toContain("Connect your\nmedical records.");
    expect(plain).toContain("From your doctor or hospital.");
  });

  it.each([
    ["?provider=epic-gone", "/connect/medical-records/card"],
    ["?provider=", "/connect/medical-records/card"],
    ["?provider=EPIC-HARBOR-VALLEY", "/connect/medical-records/card?provider=epic-harbor-valley"],
    ["?provider=epic-harbor-valley&v=2", "/connect/medical-records/card?provider=epic-harbor-valley"],
  ])("sends every other card address to the card's one address (%s)", async (query, address) => {
    const response = await cardResponse(query);
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`https://www.withmurph.ai${address}`);
  });

  it("offers the app without it, and the website's records page for someone who cannot use it", async () => {
    const html = renderToStaticMarkup(await MedicalRecordsLinkPage(props("epic-harbor-valley")));
    expect(html).toContain("Connect Harbor Valley Health in Murph.");
    expect(html).toContain('href="https://apps.apple.com/us/app/murph-ai/id6786145859"');
    expect(html).toContain('href="/records/connect?launch=clinical-records"');
    expect(renderToStaticMarkup(await MedicalRecordsLinkPage(props()))).toContain("Connect your medical records in Murph.");
  });
});
