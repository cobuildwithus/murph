import { buildHostedLobPhysicalNoteUsageRecord } from "@/src/lib/hosted-execution/usage-lob";
import { buildHostedLiveUsageRecord } from "@murphai/hosted-execution/assistant-usage";
import { jsonError } from "@/src/lib/hosted-onboarding/http";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { readHostedImageGenerationAccess } from "@/src/lib/hosted-onboarding/image-generation-access";
import { HostedBillingStatus } from "@prisma/client";
import {
  HOSTED_AI_USAGE_ALLOWANCE_PRICED_MODELS,
} from "@murphai/hosted-execution/runtime-control";
import {
  buildHostedGeminiVideoAnalysisUsageRecord,
  buildHostedElevenLabsMusicUsageRecord,
  buildHostedTranscriptionUsageRecord,
  buildHostedXaiSearchUsageRecord,
  parseAssistantUsageRecord,
  ASSISTANT_IDLE_COMPACTION_USAGE_ESTIMATE_SOURCE_PATH,
  ASSISTANT_IDLE_COMPACTION_USAGE_ESTIMATE_VERSION,
  type AssistantUsageRecord,
} from "@murphai/hosted-execution/assistant-usage";
import {
  parseHostedRuntimeUsageRecordRequest,
} from "@murphai/hosted-execution/parsers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const usageCreditMocks = vi.hoisted(() => ({
  admitHostedGroupSponsorshipRefillTx: vi.fn(),
  settleHostedUsageCreditForUsageTx: vi.fn(),
}));

// These cases exercise ordinary billing; game-funded rooms have PostgreSQL
// proofs over the exact pair and primary-room ledger.
vi.mock("@/src/lib/game/chat-access", () => ({
  GAME_CHAT_SETTLED_ACCESS_MS: 7 * 86_400_000,
  readGameChatFundingRooms: vi.fn(async () => new Map()),
}));

// An allowance read must not initialize Family billing, email or signaling workflows.
vi.mock("@/src/lib/hosted-onboarding/family-plan", () => {
  throw new Error("Allowance reads must not load the Family mutation workflow.");
});

vi.mock("@/src/lib/hosted-execution/usage-credit-usage-settlement", () => ({
  settleHostedUsageCreditForUsageTx:
    usageCreditMocks.settleHostedUsageCreditForUsageTx,
}));

vi.mock("@/src/lib/hosted-groups/group-sponsorship-authorization", () => ({
  admitHostedGroupSponsorshipRefillTx:
    usageCreditMocks.admitHostedGroupSponsorshipRefillTx,
}));

import {
  accountHostedAiUsageForAllowanceTx,
  checkHostedAiUsageGate,
  priceHostedAiUsageForAllowance,
  readHostedAiUsageGate,
  readHostedAiUsageGateSnapshots,
  reconcileHostedAiUsageGateForBillingModeChangeTx,
  resolveHostedAiUsageGate,
  settleHostedAiUsageForAllowanceTx,
} from "@/src/lib/hosted-execution/usage-allowance";
import { buildHostedRetellPhoneCallUsageRecord } from "@/src/lib/hosted-execution/usage-retell";

const DIRECT_PULSE_ALLOWANCE_USD_MICROS = 6_400_000n;
const DIRECT_EDGE_ALLOWANCE_USD_MICROS = 16_000_000n;
const DIRECT_MAX_ALLOWANCE_USD_MICROS = 40_000_000n;
const FAMILY_PULSE_ALLOWANCE_USD_MICROS = 5_600_000n;
const FAMILY_EDGE_ALLOWANCE_USD_MICROS = 15_200_000n;
const FAMILY_MAX_ALLOWANCE_USD_MICROS = 39_200_000n;

beforeEach(() => {
  vi.stubEnv("MURPH_GAME_ENABLED", "false");
  usageCreditMocks.admitHostedGroupSponsorshipRefillTx.mockReset();
  usageCreditMocks.admitHostedGroupSponsorshipRefillTx.mockResolvedValue(null);
  usageCreditMocks.settleHostedUsageCreditForUsageTx.mockReset();
  usageCreditMocks.settleHostedUsageCreditForUsageTx.mockImplementation(
    async (input: { debitUsdMicros: bigint }) => ({
      absorbedUsdMicros: input.debitUsdMicros,
      balanceUsdMicros: 0n,
      debitedUsdMicros: 0n,
      ledgerVersion: 0n,
    }),
  );
});

afterEach(() => vi.unstubAllEnvs());

const BASE_USAGE_RECORD = {
  apiKeyEnv: "OPENAI_API_KEY",
  attemptCount: 1,
  baseUrl: "https://api.openai.com/v1",
  cacheWriteTokens: null,
  cachedInputTokens: 12,
  credentialSource: "platform",
  featureKey: null,
  gatewayTags: [],
  inputTokens: 120,
  memberId: "member_123",
  occurredAt: "2026-03-29T12:00:00.000Z",
  outputTokens: 45,
  provider: "codex-cli",
  providerName: "openai",
  providerRequestId: "req_123",
  providerRequestOutcome: "succeeded",
  providerRequestOrdinal: 0,
  rawUsageJson: null,
  rawUsageJsonHash: null,
  reasoningTokens: null,
  reportingUserId: "member_123",
  requestedModel: "gpt-5.6-sol",
  routeId: "primary",
  schema: "murph.assistant-usage.v1",
  servedModel: "gpt-5.6-sol",
  sessionId: "asst_123",
  surface: null,
  tokenPricingBasis: "standard",
  totalTokens: 165,
  triggerKind: null,
  turnId: "turn_123",
  turnProfileJson: null,
  usageId: "turn_123.attempt-1",
  usageExtractionSourcePath: null,
  usageExtractionVersion: "codex-usage-v1",
} as const satisfies AssistantUsageRecord;

// Wire-compatibility fixture: the EXACT JSON body the Cloudflare interceptor
// POSTs to /api/internal/hosted-execution/usage/record after a successful xAI
// x_search response. apps/cloudflare/test/runner-egress-intercept.test.ts
// carries a byte-for-byte copy (HOSTED_XAI_SEARCH_USAGE_WIRE_FIXTURE) and
// asserts the interceptor's posted body equals it exactly, so a wire-format
// mismatch between what the Worker posts and what this route-parse +
// allowance-accounting path books fails one of the two suites. Keep both
// copies identical. The turn id, usage id, session id, and occurredAt are
// deterministic placeholders for the per-call dynamic values.
const HOSTED_XAI_SEARCH_USAGE_WIRE_FIXTURE = {
  usage: {
    apiKeyEnv: "XAI_API_KEY",
    attemptCount: 1,
    baseUrl: "https://api.x.ai",
    cacheWriteTokens: null,
    cachedInputTokens: null,
    credentialSource: "platform",
    featureKey: "x-search",
    gatewayTags: [],
    inputTokens: null,
    memberId: "member_123",
    occurredAt: "2026-03-29T12:00:00.000Z",
    outputTokens: null,
    provider: "xai",
    providerName: "xAI",
    providerRequestId: "resp_xai_123",
    rawUsageJson: {
      cost_in_usd_ticks: 987_654_321,
      input_tokens: 900,
      input_tokens_details: { cached_tokens: 100 },
      output_tokens: 120,
      output_tokens_details: { reasoning_tokens: 40 },
    },
    rawUsageJsonHash: null,
    reasoningTokens: null,
    reportingUserId: null,
    requestedModel: "grok-4.5",
    routeId: null,
    schema: "murph.assistant-usage.v1",
    servedModel: null,
    sessionId: "turn_xai_search_00000000000000000000000000000000",
    surface: "hosted-runner",
    tokenPricingBasis: "standard",
    totalTokens: null,
    triggerKind: "x-search",
    turnId: "turn_xai_search_00000000000000000000000000000000",
    turnProfileJson: null,
    usageId: "turn_xai_search_00000000000000000000000000000000.attempt-1",
    usageExtractionSourcePath: "xai.responses",
    usageExtractionVersion: "xai-x-search-v1",
  },
} as const;

function cloneHostedXaiSearchUsageWireBody(): {
  usage: Record<string, unknown> & { rawUsageJson: Record<string, unknown> };
} {
  return JSON.parse(JSON.stringify(HOSTED_XAI_SEARCH_USAGE_WIRE_FIXTURE)) as {
    usage: Record<string, unknown> & { rawUsageJson: Record<string, unknown> };
  };
}

type AllowanceExecuteRaw = (sql: TemplateStringsArray, ...params: unknown[]) => Promise<number>;
type AllowanceExecuteRawMock = ReturnType<typeof vi.fn<AllowanceExecuteRaw>>;
type AllowanceQueryRaw = (
  sql: TemplateStringsArray,
  ...params: unknown[]
) => Promise<unknown[]>;

function buildMalformedOpenAiImageUsageRecords(input: {
  occurredAt?: AssistantUsageRecord["occurredAt"];
} = {}): AssistantUsageRecord[] {
  const occurredAt = input.occurredAt ?? BASE_USAGE_RECORD.occurredAt;

  return [
    {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: null,
      inputTokens: null,
      occurredAt,
      outputTokens: null,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: null,
      requestedModel: "gpt-image-2",
      servedModel: null,
      totalTokens: null,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    },
    {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 100,
      inputTokens: 1_300,
      occurredAt,
      outputTokens: null,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        input_tokens: 1_300,
        input_tokens_details: {
          cached_tokens: 100,
          image_tokens: 1_000,
          text_tokens: 300,
        },
        total_tokens: 1_300,
      },
      requestedModel: "gpt-image-2",
      servedModel: null,
      totalTokens: 1_300,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    },
    {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: null,
      inputTokens: null,
      occurredAt,
      outputTokens: 400,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        output_tokens: 400,
        output_tokens_details: {
          image_tokens: 400,
          reasoning_tokens: 0,
          text_tokens: 0,
        },
        total_tokens: 400,
      },
      requestedModel: "gpt-image-2",
      servedModel: null,
      totalTokens: 400,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    },
  ] satisfies AssistantUsageRecord[];
}

function buildInconsistentOpenAiImageUsageRecords(): AssistantUsageRecord[] {
  return [
    {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 0,
      inputTokens: 100,
      outputTokens: 400,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        input_tokens: 101,
        output_tokens: 400,
        total_tokens: 500,
      },
      requestedModel: "gpt-image-2",
      servedModel: null,
      totalTokens: 500,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    },
    {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 0,
      inputTokens: 100,
      outputTokens: 400,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        input_tokens: 100,
        input_tokens_details: {
          cached_tokens: 0,
          image_tokens: 0,
          text_tokens: 300,
        },
        output_tokens: 400,
        total_tokens: 500,
      },
      requestedModel: "gpt-image-2",
      servedModel: null,
      totalTokens: 500,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    },
    {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 150,
      inputTokens: 100,
      outputTokens: 400,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        input_tokens: 100,
        input_tokens_details: {
          cached_tokens: 150,
          image_tokens: 0,
          text_tokens: 100,
        },
        output_tokens: 400,
        total_tokens: 500,
      },
      requestedModel: "gpt-image-2",
      servedModel: null,
      totalTokens: 500,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    },
    {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 0,
      inputTokens: 100,
      outputTokens: 400,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        input_tokens: 100,
        input_tokens_details: {
          cached_tokens: 0,
          image_tokens: 0,
          text_tokens: 100,
        },
        output_tokens: 400,
        output_tokens_details: {
          image_tokens: 399,
          reasoning_tokens: 0,
          text_tokens: 0,
        },
        total_tokens: 500,
      },
      requestedModel: "gpt-image-2",
      servedModel: null,
      totalTokens: 500,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    },
    {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 0,
      inputTokens: 100,
      outputTokens: 400,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        input_tokens: 100,
        output_tokens: 400,
        total_tokens: 999,
      },
      requestedModel: "gpt-image-2",
      servedModel: null,
      totalTokens: 999,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    },
  ] satisfies AssistantUsageRecord[];
}

function buildAggregateOnlyOpenAiImageUsageRecord(): AssistantUsageRecord {
  return {
    ...BASE_USAGE_RECORD,
    cachedInputTokens: 0,
    inputTokens: 120,
    outputTokens: 40,
    provider: "openai-images",
    providerName: "OpenAI Images",
    rawUsageJson: {
      input_tokens: 120,
      output_tokens: 40,
      total_tokens: 160,
    },
    requestedModel: "openai/gpt-image-2",
    servedModel: null,
    totalTokens: 160,
    usageExtractionSourcePath: "openai.images.edit",
    usageExtractionVersion: "openai-images-v1",
  } satisfies AssistantUsageRecord;
}

describe("hosted AI usage allowance pricing", () => {
  it.each([
    ["gpt-6.1-terra", 855_000n, 1_547_500n],
    ["gpt-6.2-astra", 6_840_000n, 12_380_000n],
    ["gpt-6.2-sol", 1_710_000n, 3_095_000n],
    ["gpt-6.1-sol", 1_710_000n, 3_095_000n],
    ["gpt-6-sol", 1_720_000n, 3_115_000n],
    ["gpt-6-luna", 86_000n, 155_750n],
  ] as const)("prices %s with its configured cache and service-tier rates", (model, shortCost, longCost) => {
    for (const [tokenPricingBasis, numerator, denominator] of [
      ["standard", 1n, 1n], ["openai-flex", 1n, 2n], ["openai-priority", 2n, 1n],
    ] as const) {
      for (const [inputTokens, expected] of [[200_000, shortCost], [300_000, longCost]] as const) {
        const priced = priceHostedAiUsageForAllowance({
          ...BASE_USAGE_RECORD,
          requestedModel: model,
          servedModel: `openai/${model}-2026-09-22`,
          inputTokens,
          cachedInputTokens: 100_000,
          cacheWriteTokens: 100_000,
          outputTokens: 145_000,
          tokenPricingBasis,
        });
        expect(priced).toMatchObject({
          costUsdMicros: expected * numerator / denominator,
          counted: true,
          pricingVersion: model.startsWith("gpt-6.2-")
            ? `${tokenPricingBasis === "openai-flex" ? "murph-estimate" : "openai-api-pricing"}-2026-11-17-${model}-${tokenPricingBasis}`
            : model === "gpt-6.1-terra"
            ? `openai-api-pricing-2026-10-26-gpt-6.1-terra-${tokenPricingBasis}`
            : model === "gpt-6.1-sol"
            ? `openai-api-pricing-2026-09-29-gpt-6.1-sol-${tokenPricingBasis}`
            : `openai-api-pricing-2026-09-22-gpt-6-sol-luna-${tokenPricingBasis}`,
          pricingSnapshot: { model, modelSource: "served", pricingSource: "https://developers.openai.com/api/docs/pricing" },
        });
      }
    }
  });

  it("prices platform usage from uncached input, cached input, and output tokens", () => {
    expect(priceHostedAiUsageForAllowance(BASE_USAGE_RECORD)).toMatchObject({
      costUsdMicros: 1337n,
      counted: true,
      pricingSnapshot: {
        standardCostUsdMicros: "1337",
        tokenPricingAdjustment: {
          denominator: "1",
          numerator: "1",
        },
        tokenPricingBasis: "standard",
      },
      pricingVersion: "openai-api-pricing-2026-08-21-gpt-5.6-standard",
    });
  });

  it("prices OpenAI flex token usage at 50% for allowance accounting", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      tokenPricingBasis: "openai-flex",
    })).toMatchObject({
      costUsdMicros: 669n,
      counted: true,
      pricingSnapshot: {
        standardCostUsdMicros: "1337",
        tokenPricingAdjustment: {
          denominator: "2",
          numerator: "1",
        },
        tokenPricingBasis: "openai-flex",
      },
      pricingVersion: "openai-api-pricing-2026-08-21-gpt-5.6-openai-flex",
    });
  });

  it("prices OpenAI priority token usage at 200% for allowance accounting", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      tokenPricingBasis: "openai-priority",
    })).toMatchObject({
      costUsdMicros: 2_674n,
      counted: true,
      pricingSnapshot: {
        standardCostUsdMicros: "1337",
        tokenPricingAdjustment: {
          denominator: "1",
          numerator: "2",
        },
        tokenPricingBasis: "openai-priority",
      },
      pricingVersion:
        "openai-api-pricing-2026-08-27-gpt-5.6-openai-priority",
    });
  });

  it.each([
    [272_000, "standard", 4_220_000n],
    [272_001, "standard", 7_365_020n],
    [272_000, "openai-flex", 2_110_000n],
    [272_001, "openai-flex", 3_682_510n],
  ] as const)("prices Astra at %i input tokens with %s accounting", (inputTokens, tokenPricingBasis, expected) => {
    const result = priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: "gpt-6-astra",
      servedModel: "openai/gpt-6-astra-2026-09-04",
      inputTokens,
      cachedInputTokens: 100_000,
      cacheWriteTokens: 100_000,
      outputTokens: 43_000,
      tokenPricingBasis,
    });
    expect(result.costUsdMicros).toBe(expected);
    expect(result.pricingVersion).toBe(`openai-api-pricing-2026-09-04-gpt-6-astra-${tokenPricingBasis}`);
    expect(result.pricingSnapshot).toMatchObject({ model: "gpt-6-astra", modelSource: "served", pricingSource: "https://developers.openai.com/api/docs/models/gpt-6-astra" });
  });

  it.each(["gpt-6.1-terra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"])("does not mistake cumulative %s input for a long request", (model) => {
    const result = priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: model,
      servedModel: model,
      inputTokens: 400_000,
      cachedInputTokens: 0,
      outputTokens: 10_000,
      usageExtractionSourcePath: "thread.tokenUsage.total.delta",
    });
    expect(result.costUsdMicros).toBe(model === "gpt-6.1-terra" ? 450_000n : model === "gpt-6-astra" ? 4_500_000n : (model === "gpt-6-sol" || model === "gpt-6.1-sol") ? 900_000n : 45_000n);
  });

  it("prices GPT-5.6 model slugs with official standard and flex accounting", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: "gpt-5.6-sol",
      servedModel: "openai/gpt-5.6-sol-2026-07-08",
    })).toMatchObject({
      costUsdMicros: 1337n,
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-sol",
        modelSource: "served",
        pricingSource: "https://developers.openai.com/api/docs/pricing",
        ratesUsdMicrosPerMillionTokens: {
          cachedInput: "400000",
          cacheWrite: "5000000",
          input: "4000000",
          output: "20000000",
        },
        requestedModel: "gpt-5.6-sol",
        servedModel: "openai/gpt-5.6-sol-2026-07-08",
        tokenPricingBasis: "standard",
      },
      pricingVersion: "openai-api-pricing-2026-08-21-gpt-5.6-standard",
    });

    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      providerName: "hosted-openai",
      requestedModel: "gpt-5.6-luna",
      servedModel: "gpt-5.6-luna",
      tokenPricingBasis: "openai-flex",
    })).toMatchObject({
      costUsdMicros: 39n,
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-luna",
        pricingSource: "https://developers.openai.com/api/docs/pricing",
        ratesUsdMicrosPerMillionTokens: {
          cachedInput: "20000",
          cacheWrite: "250000",
          input: "200000",
          output: "1200000",
        },
        tokenPricingAdjustment: {
          denominator: "2",
          numerator: "1",
        },
        tokenPricingBasis: "openai-flex",
      },
      pricingVersion: "openai-api-pricing-2026-08-21-gpt-5.6-openai-flex",
    });

    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      providerName: "hosted-openai",
      requestedModel: "gpt-5.6-luna",
      servedModel: "gpt-5.6-luna",
      tokenPricingBasis: "openai-priority",
    })).toMatchObject({
      costUsdMicros: 154n,
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-luna",
        tokenPricingAdjustment: {
          denominator: "1",
          numerator: "2",
        },
        tokenPricingBasis: "openai-priority",
      },
      pricingVersion:
        "openai-api-pricing-2026-08-27-gpt-5.6-openai-priority",
    });
  });

  it("prices canonical model reroutes from the served model", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: "gpt-5.6-luna",
      servedModel: "gpt-5.6-sol",
    })).toMatchObject({
      costUsdMicros: 1_337n,
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-sol",
        modelSource: "served",
        requestedModel: "gpt-5.6-luna",
        servedModel: "gpt-5.6-sol",
      },
    });

    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: "gpt-5.6-sol",
      servedModel: "gpt-5.6-luna",
    })).toMatchObject({
      costUsdMicros: 77n,
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-luna",
        modelSource: "served",
        requestedModel: "gpt-5.6-sol",
        servedModel: "gpt-5.6-luna",
      },
    });
  });

  it("prices GPT-5.6 Sol tokens at the current Standard and Flex rates", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      cacheWriteTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      inputTokens: 3_000_000,
      outputTokens: 1_000_000,
      requestedModel: "gpt-5.6-sol",
      servedModel: "gpt-5.6-sol",
      totalTokens: 4_000_000,
    })).toMatchObject({
      costUsdMicros: 29_400_000n,
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-sol",
        ratesUsdMicrosPerMillionTokens: {
          cachedInput: "400000",
          cacheWrite: "5000000",
          input: "4000000",
          output: "20000000",
        },
        standardCostUsdMicros: "29400000",
        tokenPricingBasis: "standard",
        tokens: {
          billableInput: "1000000",
          cacheWrite: "1000000",
          cachedInput: "1000000",
          input: "3000000",
          output: "1000000",
        },
      },
      pricingVersion: "openai-api-pricing-2026-08-21-gpt-5.6-standard",
    });

    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      cacheWriteTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      inputTokens: 3_000_000,
      outputTokens: 1_000_000,
      requestedModel: "gpt-5.6-sol",
      servedModel: "gpt-5.6-sol",
      tokenPricingBasis: "openai-flex",
      totalTokens: 4_000_000,
    })).toMatchObject({
      costUsdMicros: 14_700_000n,
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-sol",
        ratesUsdMicrosPerMillionTokens: {
          cachedInput: "400000",
          cacheWrite: "5000000",
          input: "4000000",
          output: "20000000",
        },
        standardCostUsdMicros: "29400000",
        tokenPricingAdjustment: {
          denominator: "2",
          numerator: "1",
        },
        tokenPricingBasis: "openai-flex",
      },
      pricingVersion: "openai-api-pricing-2026-08-21-gpt-5.6-openai-flex",
    });
  });

  it("applies OpenAI flex adjustment once to the rounded standard token cost", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 1,
      inputTokens: 2,
      outputTokens: 0,
      tokenPricingBasis: "openai-flex",
      totalTokens: 2,
    })).toMatchObject({
      costUsdMicros: 3n,
      counted: true,
      pricingSnapshot: {
        standardCostUsdMicros: "5",
        tokenPricingAdjustment: {
          denominator: "2",
          numerator: "1",
        },
        tokenPricingBasis: "openai-flex",
      },
    });
  });

  it.each(["gpt-image-2", "gpt-image-2.5-flare", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst"])("prices %s image generation text, image, and output tokens", (model) => {
    const generatedImage = {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 0,
      inputTokens: 1_300,
      outputTokens: 400,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        input_tokens: 1_300,
        input_tokens_details: {
          cached_tokens: 0,
          image_tokens: 1_000,
          text_tokens: 300,
        },
        output_tokens: 400,
        output_tokens_details: {
          image_tokens: 400,
          reasoning_tokens: 0,
          text_tokens: 0,
        },
        total_tokens: 1_700,
      },
      requestedModel: model,
      servedModel: null,
      totalTokens: 1_700,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    } satisfies AssistantUsageRecord;

    expect(priceHostedAiUsageForAllowance(generatedImage)).toMatchObject({
      costUsdMicros: 21_500n,
      counted: true,
      pricingSnapshot: {
        model,
        modelSource: "requested",
        pricingSource: "https://developers.openai.com/api/docs/pricing",
        standardCostUsdMicros: "21500",
        tokenPricingBasis: "standard",
        tokens: {
          openAiImage: {
            billableImageInput: "1000",
            billableTextInput: "300",
            cachedInput: "0",
            cachedInputAllocation: "single_modality_only",
            cachedTextInput: "0",
            imageInput: "1000",
            output: "400",
            textInput: "300",
          },
        },
      },
      pricingVersion: "openai-image-api-pricing-2026-07-08-standard",
    });
  });

  it("prices mixed cached OpenAI image input with conservative text-first allocation", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 100,
      inputTokens: 1_300,
      outputTokens: 400,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        input_tokens: 1_300,
        input_tokens_details: {
          cached_tokens: 100,
          image_tokens: 1_000,
          text_tokens: 300,
        },
        output_tokens: 400,
        total_tokens: 1_700,
      },
      requestedModel: "gpt-image-2",
      servedModel: null,
      totalTokens: 1_700,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    })).toMatchObject({
      costUsdMicros: 21_125n,
      counted: true,
      pricingSnapshot: {
        standardCostUsdMicros: "21125",
        tokens: {
          openAiImage: {
            billableImageInput: "1000",
            billableTextInput: "200",
            cachedImageInput: "0",
            cachedInput: "100",
            cachedInputAllocation: "text_first_conservative",
            cachedTextInput: "100",
            imageInput: "1000",
            output: "400",
            textInput: "300",
          },
        },
      },
      pricingVersion: "openai-image-api-pricing-2026-07-08-standard",
    });
  });

  it("rejects OpenAI image usage with OpenAI flex token pricing", () => {
    expect(() => priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 0,
      inputTokens: 1_300,
      outputTokens: 400,
      provider: "openai-images",
      providerName: "OpenAI Images",
      rawUsageJson: {
        input_tokens: 1_300,
        input_tokens_details: {
          cached_tokens: 0,
          image_tokens: 1_000,
          text_tokens: 300,
        },
        output_tokens: 400,
        total_tokens: 1_700,
      },
      requestedModel: "gpt-image-2",
      servedModel: null,
      tokenPricingBasis: "openai-flex",
      totalTokens: 1_700,
      usageExtractionSourcePath: "openai.images.generate",
      usageExtractionVersion: "openai-images-v1",
    })).toThrow("OpenAI image hosted AI usage must use standard token pricing basis");
  });

  it("does not treat GPT Image 2 as a generic token-priced chat model", () => {
    expect(() => priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      provider: "codex-cli",
      providerName: "openai",
      requestedModel: "gpt-image-2",
      servedModel: "gpt-image-2",
    })).toThrow("pricing is missing");
  });

  it("accepts production OpenAI provider evidence for OpenAI flex token pricing", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      providerName: "hosted-openai",
      tokenPricingBasis: "openai-flex",
    })).toMatchObject({
      costUsdMicros: 669n,
      counted: true,
      pricingSnapshot: {
        tokenPricingBasis: "openai-flex",
      },
    });
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      providerName: "openai",
      tokenPricingBasis: "openai-flex",
    })).toMatchObject({
      costUsdMicros: 669n,
      counted: true,
      pricingSnapshot: {
        tokenPricingBasis: "openai-flex",
      },
    });
  });

  it("rejects OpenAI flex token pricing without OpenAI provider evidence", () => {
    expect(() => priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      providerName: "unsupported-provider",
      tokenPricingBasis: "openai-flex",
    })).toThrow(
      "OpenAI token pricing adjustments require OpenAI provider evidence",
    );
    expect(() => priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      providerName: "anthropic",
      tokenPricingBasis: "openai-flex",
    })).toThrow(
      "OpenAI token pricing adjustments require OpenAI provider evidence",
    );
    expect(() => priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      providerName: "openai-local-test",
      tokenPricingBasis: "openai-flex",
    })).toThrow(
      "OpenAI token pricing adjustments require OpenAI provider evidence",
    );
    expect(() => priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      providerName: "unsupported-provider",
      tokenPricingBasis: "openai-priority",
    })).toThrow(
      "OpenAI token pricing adjustments require OpenAI provider evidence",
    );
  });

  it("records member-provided credential usage without counting it against allowance", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      credentialSource: "member",
    })).toMatchObject({
      costUsdMicros: 0n,
      counted: false,
    });
  });

  it("validates OpenAI flex evidence before returning uncounted member usage", () => {
    expect(() => priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      credentialSource: "member",
      providerName: "unsupported-provider",
      tokenPricingBasis: "openai-flex",
    })).toThrow(
      "OpenAI token pricing adjustments require OpenAI provider evidence",
    );

    expect(() => priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      credentialSource: "member",
      providerName: "openai",
      requestedModel: "gpt-unpriced",
      servedModel: "gpt-unpriced",
      tokenPricingBasis: "openai-flex",
    })).toThrow("pricing is missing");
  });

  it("counts estimated idle compaction fallback usage in allowance accounting", () => {
    const estimatedIdleCompaction = {
      ...BASE_USAGE_RECORD,
      cachedInputTokens: null,
      featureKey: "assistant_idle_compact",
      inputTokens: 125_000,
      outputTokens: null,
      servedModel: null,
      surface: "hosted-runtime",
      totalTokens: 125_000,
      triggerKind: "automation_idle_compact",
    } satisfies AssistantUsageRecord;
    const markedEstimatedIdleCompaction = {
      ...estimatedIdleCompaction,
      usageExtractionSourcePath: ASSISTANT_IDLE_COMPACTION_USAGE_ESTIMATE_SOURCE_PATH,
      usageExtractionVersion: ASSISTANT_IDLE_COMPACTION_USAGE_ESTIMATE_VERSION,
    } satisfies AssistantUsageRecord;

    expect(priceHostedAiUsageForAllowance(estimatedIdleCompaction)).toMatchObject({
      costUsdMicros: 500000n,
      counted: true,
    });
    expect(priceHostedAiUsageForAllowance(markedEstimatedIdleCompaction)).toMatchObject({
      costUsdMicros: 500000n,
      counted: true,
      pricingSnapshot: {
        credentialSource: "platform",
        tokens: {
          cachedInput: "0",
          input: "125000",
          output: "0",
          total: "125000",
        },
      },
    });
    expect(priceHostedAiUsageForAllowance({
      ...markedEstimatedIdleCompaction,
      surface: null,
    })).toMatchObject({
      costUsdMicros: 500000n,
      counted: true,
    });
    expect(priceHostedAiUsageForAllowance({
      ...markedEstimatedIdleCompaction,
      providerRequestId: null,
    })).toMatchObject({
      costUsdMicros: 500000n,
      counted: true,
    });
  });

  it("fails closed for unknown platform model prices", () => {
    expect(() => priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: "gpt-unpriced",
      servedModel: "gpt-unpriced",
    })).toThrow("pricing is missing");
  });

  it("prices every hosted assistant launch model accepted by deploy preflight", () => {
    for (const model of HOSTED_AI_USAGE_ALLOWANCE_PRICED_MODELS) {
      expect(priceHostedAiUsageForAllowance({
        ...BASE_USAGE_RECORD,
        requestedModel: model,
        servedModel: model,
      })).toMatchObject({
        counted: true,
      });
    }
  });

  it("prices provider-prefixed OpenAI model ids", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: "openai/gpt-5.6-sol",
      servedModel: "openai/gpt-5.6-sol",
    })).toMatchObject({
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-sol",
      },
    });
  });

  it("prices direct OpenAI dated gpt-5.6-sol snapshots", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: "gpt-5.6-sol-2026-07-08",
      servedModel: "gpt-5.6-sol-2026-07-08",
    })).toMatchObject({
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-sol",
        modelSource: "served",
        requestedModel: "gpt-5.6-sol-2026-07-08",
        servedModel: "gpt-5.6-sol-2026-07-08",
      },
    });
  });

  it("falls back to a recognized requested model when the served model is decorated", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: "gpt-5.6-sol",
      servedModel: "gpt-5.6-sol-production",
    })).toMatchObject({
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-sol",
        modelSource: "requested",
        requestedModel: "gpt-5.6-sol",
        servedModel: "gpt-5.6-sol-production",
      },
    });
  });

  it("keeps raw requested and served model ids in the pricing snapshot", () => {
    expect(priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      requestedModel: "gpt-unpriced",
      servedModel: "openai/gpt-5.6-sol",
    })).toMatchObject({
      counted: true,
      pricingSnapshot: {
        model: "gpt-5.6-sol",
        modelSource: "served",
        requestedModel: "gpt-unpriced",
        servedModel: "openai/gpt-5.6-sol",
      },
    });
  });

  it("prices Gemini 3.8 Flash video analysis with thinking in the output bucket", () => {
    const usage = buildHostedGeminiVideoAnalysisUsageRecord({
      memberId: "member_123",
      model: "gemini-3.8-flash",
      occurredAt: "2026-08-20T12:00:00.000Z",
      providerRequestId: "gemini_request_123",
      usage: {
        cachedContentTokenCount: 16,
        candidatesTokenCount: 80,
        promptTokenCount: 320,
        thoughtsTokenCount: 24,
        totalTokenCount: 424,
      },
    });

    expect(priceHostedAiUsageForAllowance(usage)).toEqual({
      costUsdMicros: 620n,
      counted: true,
      pricingSnapshot: {
        credentialSource: "platform",
        model: "gemini-3.8-flash",
        modelSource: "requested",
        pricingSource: "https://ai.google.dev/gemini-api/docs/pricing",
        pricingWindow: {
          effectiveFrom: null,
          effectiveThrough: "2026-12-31T23:59:59.999Z",
        },
        ratesUsdMicrosPerMillionTokens: {
          cachedInput: "75000",
          input: "750000",
          outputIncludingThinking: "3750000",
        },
        requestedModel: "gemini-3.8-flash",
        schema: "murph.hosted-ai-usage-allowance-pricing.v1",
        servedModel: null,
        standardCostUsdMicros: "620",
        tokenPricingBasis: "standard",
        tokens: {
          billableCachedInput: "16",
          billableNonCachedInput: "304",
          billableOutputIncludingThinking: "104",
          cachedInput: "16",
          cachedInputIncludedInPromptInput: "16",
          cacheWrite: "0",
          input: "320",
          output: "80",
          providerTotal: "424",
          reasoning: "24",
          total: "424",
        },
      },
      pricingVersion:
        "gemini-3.8-flash-video-pricing-through-2026-12-31",
    });

    expect(priceHostedAiUsageForAllowance({
      ...usage,
      occurredAt: "2027-01-01T00:00:00.000Z",
    })).toMatchObject({
      costUsdMicros: 1_239n,
      pricingSnapshot: {
        pricingWindow: {
          effectiveFrom: "2027-01-01T00:00:00.000Z",
          effectiveThrough: null,
        },
        ratesUsdMicrosPerMillionTokens: {
          cachedInput: "150000",
          input: "1500000",
          outputIncludingThinking: "7500000",
        },
      },
      pricingVersion: "gemini-3.8-flash-video-pricing-from-2027-01-01",
    });

    const previousModelUsage = buildHostedGeminiVideoAnalysisUsageRecord({
      memberId: "member_123",
      model: "gemini-3.7-flash",
      occurredAt: "2026-08-20T12:00:00.000Z",
      providerRequestId: "gemini_request_123",
      usage: {
        cachedContentTokenCount: 16,
        candidatesTokenCount: 80,
        promptTokenCount: 320,
        thoughtsTokenCount: 24,
        totalTokenCount: 424,
      },
    });

    expect(priceHostedAiUsageForAllowance(previousModelUsage)).toMatchObject({
      counted: true,
      pricingSnapshot: {
        model: "gemini-3.7-flash",
        requestedModel: "gemini-3.7-flash",
      },
      pricingVersion:
        "gemini-3.7-flash-video-pricing-through-2026-12-31",
    });
  });

  it("fails closed when Gemini video usage drifts from its Worker-authored shape", () => {
    const usage = buildHostedGeminiVideoAnalysisUsageRecord({
      memberId: "member_123",
      model: "gemini-3.8-flash",
      occurredAt: "2026-08-20T12:00:00.000Z",
      usage: {
        candidatesTokenCount: 80,
        promptTokenCount: 320,
        thoughtsTokenCount: 24,
        totalTokenCount: 424,
      },
    });

    for (const malformed of [
      {
        ...usage,
        requestedModel: "gemini-3.7-pro",
      },
      {
        ...usage,
        rawUsageJson: {
          candidatesTokenCount: 80,
          promptTokenCount: 320,
          thoughtsTokenCount: 25,
          totalTokenCount: 424,
        },
      },
      {
        ...usage,
        rawUsageJson: {
          candidatesTokenCount: 80,
          promptTokenCount: 320,
          thoughtsTokenCount: 24,
          totalTokenCount: 425,
        },
        totalTokens: 425,
      },
      {
        ...usage,
        rawUsageJson: {
          candidatesTokenCount: 80,
          promptTokenCount: 320,
          thoughtsTokenCount: 24,
        },
      },
    ] satisfies AssistantUsageRecord[]) {
      expect(() => priceHostedAiUsageForAllowance(malformed)).toThrow(
        "pricing is missing",
      );
    }

    expect(() => priceHostedAiUsageForAllowance({
      ...usage,
      tokenPricingBasis: "openai-flex",
    })).toThrow(
      "Gemini video-analysis hosted AI usage must use standard token pricing basis",
    );
  });

  it("prices Gemini input-only usage when a blocked response omits candidates", () => {
    const usage = buildHostedGeminiVideoAnalysisUsageRecord({
      memberId: "member_123",
      model: "gemini-3.8-flash",
      occurredAt: "2026-08-20T12:00:00.000Z",
      usage: {
        promptTokenCount: 320,
        totalTokenCount: 320,
      },
    });

    expect(usage.outputTokens).toBeNull();
    expect(priceHostedAiUsageForAllowance(usage)).toMatchObject({
      costUsdMicros: 240n,
      counted: true,
      pricingSnapshot: {
        tokens: {
          billableNonCachedInput: "320",
          billableOutputIncludingThinking: "0",
        },
      },
    });
  });

  it("prices Workers AI transcription by audio duration at $0.00051 per minute", () => {
    const transcription = {
      ...BASE_USAGE_RECORD,
      apiKeyEnv: null,
      baseUrl: null,
      cachedInputTokens: null,
      featureKey: "audio-transcription",
      inputTokens: null,
      outputTokens: null,
      provider: "workers-ai",
      providerName: "Workers AI",
      providerRequestId: null,
      rawUsageJson: { audioBytes: 1_048_576, durationMs: 60_000 },
      requestedModel: "@cf/openai/whisper-large-v3-turbo",
      servedModel: null,
      totalTokens: null,
      usageExtractionSourcePath: "workers-ai.transcribe",
      usageExtractionVersion: "workers-ai-transcribe-v1",
    } satisfies AssistantUsageRecord;

    // One full audio minute costs exactly the Workers AI per-minute rate.
    expect(priceHostedAiUsageForAllowance(transcription)).toMatchObject({
      costUsdMicros: 510n,
      counted: true,
      pricingSnapshot: {
        audio: {
          durationMs: "60000",
          usdMicrosPerAudioMinute: "510",
        },
        model: "@cf/openai/whisper-large-v3-turbo",
        modelSource: "requested",
      },
      pricingVersion: "workers-ai-audio-pricing-2026-06-12",
    });

    // Partial minutes prorate with ceil rounding (2.94s ≈ 25 USD micros).
    expect(priceHostedAiUsageForAllowance({
      ...transcription,
      rawUsageJson: { audioBytes: 1_048_576, durationMs: 2_940 },
    })).toMatchObject({
      costUsdMicros: 25n,
      counted: true,
    });

    // Missing duration records a zero-cost counted row instead of throwing.
    expect(priceHostedAiUsageForAllowance({
      ...transcription,
      rawUsageJson: { audioBytes: 1_048_576 },
    })).toMatchObject({
      costUsdMicros: 0n,
      counted: true,
      pricingSnapshot: {
        audio: {
          durationMs: null,
        },
      },
    });

    // Member-credential audio rows are recorded without counting, like tokens.
    expect(priceHostedAiUsageForAllowance({
      ...transcription,
      credentialSource: "member",
    })).toMatchObject({
      costUsdMicros: 0n,
      counted: false,
    });

    expect(() => priceHostedAiUsageForAllowance({
      ...transcription,
      tokenPricingBasis: "openai-flex",
    })).toThrow("Audio-priced hosted AI usage must use standard token pricing basis");

    // A token-bearing row that merely claims the whisper id is not a
    // transcription record; it fails closed through token-model pricing.
    expect(() => priceHostedAiUsageForAllowance({
      ...transcription,
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
    })).toThrow("pricing is missing");

    // Rows that claim the Whisper model but lack the worker transcription
    // cost-basis shape fail closed through token-model pricing.
    for (const malformed of [
      {
        ...transcription,
        rawUsageJson: null,
      },
      {
        ...transcription,
        rawUsageJson: {},
      },
      {
        ...transcription,
        rawUsageJson: { durationMs: 60_000 },
      },
      {
        ...transcription,
        featureKey: "maintenance",
      },
      {
        ...transcription,
        usageExtractionSourcePath: null,
      },
      {
        ...transcription,
        cachedInputTokens: 1,
      },
      {
        ...transcription,
        cacheWriteTokens: 1,
      },
      {
        ...transcription,
        reasoningTokens: 1,
      },
    ] satisfies AssistantUsageRecord[]) {
      expect(() => priceHostedAiUsageForAllowance(malformed)).toThrow(
        "pricing is missing",
      );
    }
  });

  it("prices web-owned Retell usage from the final provider-reported cost", () => {
    const usage = buildHostedRetellPhoneCallUsageRecord({
      combinedCostUsdMicros: 187_500,
      memberId: "member_123",
      occurredAt: new Date("2026-06-25T12:00:00.000Z"),
      phoneCallId: "hpc_123",
      providerCallId: "retell_call_123",
    });

    expect(usage).toMatchObject({
      rawUsageJson: {
        combinedCostUsdMicros: 187_500,
      },
      turnId: "turn_phone_call_hpc_123",
      usageId: "turn_phone_call_hpc_123.attempt-1",
    });
    expect(priceHostedAiUsageForAllowance(usage)).toEqual({
      costUsdMicros: 187_500n,
      counted: true,
      pricingSnapshot: {
        credentialSource: "platform",
        providerCost: {
          combinedCostUsdMicros: "187500",
        },
        pricingSource: "https://docs.retellai.com/api-references/get-call",
        schema: "murph.hosted-ai-usage-allowance-pricing.v1",
        tokenPricingBasis: "standard",
      },
      pricingVersion: "retell-reported-call-cost-2026-07-16",
    });
    expect(() => parseAssistantUsageRecord(usage)).toThrow(
      "rawUsageJson.combinedCostUsdMicros is not allowed",
    );

    expect(() => priceHostedAiUsageForAllowance({
      ...usage,
      rawUsageJson: {
        combinedCostUsdMicros: 187_500,
        durationMs: 72_500,
      },
    })).toThrow("pricing is missing");

    expect(() => priceHostedAiUsageForAllowance({
      ...usage,
      rawUsageJson: {
        combinedCostUsdMicros: -1,
      },
    })).toThrow("pricing is missing");
  });

  it("prices xAI x_search from the exact provider-reported cost ticks", () => {
    const usage = buildHostedXaiSearchUsageRecord({
      memberId: "member_123",
      model: "grok-4.5",
      occurredAt: "2026-03-29T12:00:00.000Z",
      providerRequestId: "resp_abc123",
      usage: {
        cached_input_tokens: 0,
        cost_in_usd_ticks: 37_756_000,
        input_tokens: 1_234,
        output_tokens: 640,
        reasoning_tokens: 120,
      },
    });

    expect(usage).toMatchObject({
      featureKey: "x-search",
      provider: "xai",
      rawUsageJson: {
        cost_in_usd_ticks: 37_756_000,
      },
    });
    // 37,756,000 ticks / 10,000 ticks-per-micro = 3,775.6 micros → ceil 3,776
    // ($0.0037756 booked as $0.003776).
    expect(priceHostedAiUsageForAllowance(usage)).toEqual({
      costUsdMicros: 3_776n,
      counted: true,
      pricingSnapshot: {
        credentialSource: "platform",
        providerCost: {
          costInUsdTicks: "37756000",
          usdTicksPerUsdMicro: "10000",
        },
        pricingSource: "https://docs.x.ai/developers/pricing",
        schema: "murph.hosted-ai-usage-allowance-pricing.v1",
        tokenPricingBasis: "standard",
      },
      pricingVersion: "xai-x-search-pricing-2026-07-23",
    });
  });

  it("prices an exact-multiple xAI tick count without rounding up", () => {
    const usage = buildHostedXaiSearchUsageRecord({
      memberId: "member_123",
      model: "grok-4.5",
      occurredAt: "2026-03-29T12:00:00.000Z",
      usage: { cost_in_usd_ticks: 50_000_000 },
    });

    const priced = priceHostedAiUsageForAllowance(usage);
    expect(priced.costUsdMicros).toBe(5_000n);
    expect(priced.counted).toBe(true);
  });

  it("fails closed on xAI x_search rows without a valid provider-reported cost", () => {
    const base = buildHostedXaiSearchUsageRecord({
      memberId: "member_123",
      model: "grok-4.5",
      occurredAt: "2026-03-29T12:00:00.000Z",
      usage: { cost_in_usd_ticks: 37_756_000 },
    });

    for (const malformed of [
      {
        // Missing cost ticks entirely: must not price as free.
        ...base,
        rawUsageJson: { input_tokens: 1_234 },
      },
      {
        // Foreign rawUsageJson key: strict matcher must not accept the row.
        ...base,
        rawUsageJson: { cost_in_usd_ticks: 37_756_000, durationMs: 72_500 },
      },
      {
        // Token columns must stay null on the exact-cost branch.
        ...base,
        inputTokens: 1_234,
      },
      {
        // Non-integer cost ticks.
        ...base,
        rawUsageJson: { cost_in_usd_ticks: 3_775.6 },
      },
    ] satisfies AssistantUsageRecord[]) {
      expect(() => priceHostedAiUsageForAllowance(malformed)).toThrow(
        "pricing is missing",
      );
    }
  });

  it.each(["music_v2", "music_v2_5"] as const)("prices %s by generated duration without changing the rate or pricing version", model => {
    const record = buildHostedElevenLabsMusicUsageRecord({
      memberId: "member_123", model, durationMs: 45_000,
      occurredAt: "2026-11-14T12:00:00.000Z", providerRequestId: "synthetic-music-request",
    });
    for (const modelSource of ["requested", "served"] as const) {
      const usage = modelSource === "served" ? { ...record, requestedModel: null, servedModel: model } : record;
      expect(priceHostedAiUsageForAllowance(parseAssistantUsageRecord(usage))).toMatchObject({
        costUsdMicros: 112_500n, counted: true,
        pricingSnapshot: {
          model, modelSource,
          audio: { durationMs: "45000", usdMicrosPerGeneratedMinute: "150000" },
        },
        pricingVersion: "elevenlabs-music-pricing-2026-06-24",
      });
      for (const unsupported of ["music_v1", "unknown-model"]) {
        expect(() => priceHostedAiUsageForAllowance({
          ...usage, requestedModel: unsupported, servedModel: unsupported,
        })).toThrow("pricing is missing");
      }
    }
  });

  it("prices ElevenLabs TTS by character count for allowance accounting", () => {
    const voiceMemo = {
      ...BASE_USAGE_RECORD,
      apiKeyEnv: "ELEVENLABS_API_KEY",
      baseUrl: "https://api.elevenlabs.io",
      cachedInputTokens: null,
      inputTokens: null,
      outputTokens: null,
      provider: "elevenlabs",
      providerName: "ElevenLabs",
      rawUsageJson: { characterCount: 4_000 },
      requestedModel: "eleven_multilingual_v2",
      servedModel: null,
      totalTokens: null,
      usageExtractionSourcePath: "elevenlabs.text_to_speech",
      usageExtractionVersion: "elevenlabs-tts-v1",
    } satisfies AssistantUsageRecord;

    expect(priceHostedAiUsageForAllowance(voiceMemo)).toMatchObject({
      costUsdMicros: 400_000n,
      counted: true,
      pricingSnapshot: {
        characters: {
          count: "4000",
          usdMicrosPerThousandCharacters: "100000",
        },
        model: "eleven_multilingual_v2",
        modelSource: "requested",
        pricingSource: "https://elevenlabs.io/pricing/api",
      },
      pricingVersion: "elevenlabs-tts-pricing-2026-09-28",
    });

    expect(priceHostedAiUsageForAllowance({
      ...voiceMemo,
      rawUsageJson: { characterCount: 1_001 },
      requestedModel: "eleven_v4",
    })).toMatchObject({
      costUsdMicros: 80_080n,
      counted: true,
      pricingSnapshot: {
        characters: { count: "1001", usdMicrosPerThousandCharacters: "80000" },
        model: "eleven_v4",
      },
    });

    expect(priceHostedAiUsageForAllowance({
      ...voiceMemo,
      rawUsageJson: { characterCount: 1_001 },
      requestedModel: "eleven_flash_v2_5",
    })).toMatchObject({
      costUsdMicros: 50_050n,
      counted: true,
      pricingSnapshot: {
        characters: {
          count: "1001",
          usdMicrosPerThousandCharacters: "50000",
        },
        model: "eleven_flash_v2_5",
      },
    });

    expect(priceHostedAiUsageForAllowance({
      ...voiceMemo,
      credentialSource: "member",
      requestedModel: "eleven_private_test",
    })).toMatchObject({
      costUsdMicros: 0n,
      counted: false,
      pricingSnapshot: {
        model: null,
      },
    });

    expect(() => priceHostedAiUsageForAllowance({
      ...voiceMemo,
      requestedModel: "eleven_private_test",
    })).toThrow("ElevenLabs TTS pricing is missing");

    expect(() => priceHostedAiUsageForAllowance({
      ...voiceMemo,
      tokenPricingBasis: "openai-flex",
    })).toThrow("ElevenLabs TTS hosted AI usage must use standard token pricing basis");
  });
});

describe("accountHostedAiUsageForAllowanceTx", () => {
  it("claims counted usage and increments the allowance period counter", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const aggregate = vi.fn(async () => ({
      _max: {
        occurredAt: null,
      },
      _sum: {
        allowanceCostUsdMicros: null,
      },
    }));
    const tx = createAllowanceTx({
      executeRaw,
      hostedAiUsageAggregate: aggregate,
      hostedAiUsageUpdateMany: updateMany,
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-29T12:00:05.000Z"),
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).resolves.toBeNull();

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        allowanceAccountedAt: new Date("2026-03-29T12:00:05.000Z"),
        allowanceCostUsdMicros: 1337n,
        allowanceCounted: true,
        allowancePeriodEnd: new Date("2026-04-01T00:00:00.000Z"),
        allowancePeriodStart: new Date("2026-03-01T00:00:00.000Z"),
      }),
      where: {
        allowanceAccountedAt: null,
        id: "turn_123.attempt-1",
      },
    }));
    expect(aggregate).not.toHaveBeenCalled();
    expect(countPeriodMetadataUpdateCalls(tx)).toBe(1);

    const usageClaimOrder = updateMany.mock.invocationCallOrder[0];
    const periodUpdateOrder = executeRaw.mock.invocationCallOrder[0];
    expect(usageClaimOrder).toBeDefined();
    expect(periodUpdateOrder).toBeDefined();
    expect(Number(usageClaimOrder)).toBeLessThan(Number(periodUpdateOrder));

    const [sql, ...params] = executeRaw.mock.calls[0] ?? [];
    const sqlText = Array.isArray(sql) ? sql.join("") : String(sql);
    expect(sqlText).toContain('UPDATE "hosted_ai_usage_period"');
    expect(sqlText).toContain('"spent_usd_micros" = "spent_usd_micros" +');
    expect(sqlText).toContain('"last_usage_at" = GREATEST');
    expect(sqlText).toContain('"blocked_at" = CASE');
    expect(sqlText).toContain("AND");
    expect(sqlText).toContain('OR "blocked_at" IS NULL');
    expect(params).toEqual([
      1337n,
      new Date("2026-03-29T12:00:00.000Z"),
      new Date("2026-03-29T12:00:00.000Z"),
      1337n,
      0n,
      new Date("2026-03-29T12:00:05.000Z"),
      new Date("2026-03-29T12:00:05.000Z"),
      "member_123",
      new Date("2026-03-01T00:00:00.000Z"),
    ]);
    expect(usageCreditMocks.settleHostedUsageCreditForUsageTx).not.toHaveBeenCalled();

    const memberLockOrder = tx.$queryRaw.mock.invocationCallOrder[0];
    const periodLockOrder = tx.$queryRaw.mock.invocationCallOrder[1];
    const periodCreateOrder = tx.hostedAiUsagePeriod.createMany.mock.invocationCallOrder[0];
    expect(memberLockOrder).toBeDefined();
    expect(periodCreateOrder).toBeDefined();
    expect(periodLockOrder).toBeDefined();
    expect(Number(memberLockOrder)).toBeLessThan(Number(periodCreateOrder));
    expect(Number(periodCreateOrder)).toBeLessThan(Number(periodLockOrder));
    const lockSql = tx.$queryRaw.mock.calls.map(([lockStatement]) =>
      Array.isArray(lockStatement) ? lockStatement.join("") : String(lockStatement)
    );
    expect(lockSql[0]).toContain('FROM "hosted_member"');
    expect(lockSql[1]).toContain('FROM "hosted_ai_usage_period"');
  });

  it("admits one post-settlement refill at the existing thread-container capacity seam", async () => {
    const now = new Date("2026-03-29T12:00:05.000Z");
    const tx = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      limitUsdMicros: 4_500_000n,
      spentUsdMicros: 3_599_500n,
      threadContainerLimitUsdMicros: 4_500_000n,
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now,
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).resolves.toBeNull();

    expect(usageCreditMocks.admitHostedGroupSponsorshipRefillTx)
      .toHaveBeenCalledTimes(1);
    expect(usageCreditMocks.admitHostedGroupSponsorshipRefillTx)
      .toHaveBeenCalledWith({
        beneficiaryMemberId: "member_123",
        capacityState: "low",
        now,
        tx,
      });
  });

  it("uses included capacity first and settles only the excess against purchased credit", async () => {
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      executeRaw,
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      spentUsdMicros: 6_399_948n,
      usageCreditBalanceUsdMicros: 5_000n,
      usageCreditLedgerVersion: 7n,
    });
    usageCreditMocks.settleHostedUsageCreditForUsageTx.mockResolvedValueOnce({
      absorbedUsdMicros: 0n,
      balanceUsdMicros: 3_715n,
      debitedUsdMicros: 1285n,
      ledgerVersion: 8n,
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-29T12:00:05.000Z"),
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).resolves.toBeNull();

    expect(usageCreditMocks.settleHostedUsageCreditForUsageTx).toHaveBeenCalledWith({
      beneficiaryMemberId: "member_123",
      debitUsdMicros: 1285n,
      effectiveAt: new Date("2026-03-29T12:00:00.000Z"),
      sourceUsageId: "turn_123.attempt-1",
      tx,
    });
    const [, ...params] = executeRaw.mock.calls[0] ?? [];
    expect(params).toContain(3_715n);
  });

  it("settles Retell cost against included capacity before purchased credit", async () => {
    const tx = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      spentUsdMicros: 6_300_000n,
      usageCreditBalanceUsdMicros: 87_500n,
      usageCreditLedgerVersion: 7n,
    });
    usageCreditMocks.settleHostedUsageCreditForUsageTx.mockResolvedValueOnce({
      absorbedUsdMicros: 0n,
      balanceUsdMicros: 0n,
      debitedUsdMicros: 87_500n,
      ledgerVersion: 8n,
    });
    const occurredAt = new Date("2026-03-29T12:00:00.000Z");
    const usage = buildHostedRetellPhoneCallUsageRecord({
      combinedCostUsdMicros: 187_500,
      memberId: "member_123",
      occurredAt,
      phoneCallId: "hpc_credit_boundary",
      providerCallId: "retell_call_credit_boundary",
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-29T12:00:05.000Z"),
      record: usage,
      tx: tx as never,
    })).resolves.toMatchObject({
      sourceUsageId: "turn_phone_call_hpc_credit_boundary.attempt-1",
      usageCreditLedgerVersion: 8n,
    });

    expect(usageCreditMocks.settleHostedUsageCreditForUsageTx).toHaveBeenCalledWith({
      beneficiaryMemberId: "member_123",
      debitUsdMicros: 87_500n,
      effectiveAt: occurredAt,
      sourceUsageId: "turn_phone_call_hpc_credit_boundary.attempt-1",
      tx,
    });
  });

  it("books the Worker-posted xAI x_search wire payload through route parsing at the exact tick cost", async () => {
    // Same parse path as the usage record route
    // (apps/web/app/api/internal/hosted-execution/usage/record/route.ts).
    const body = parseHostedRuntimeUsageRecordRequest(
      cloneHostedXaiSearchUsageWireBody(),
    );

    const updateMany = vi.fn(async () => ({ count: 1 }));
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      executeRaw,
      hostedAiUsageUpdateMany: updateMany,
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-29T12:00:05.000Z"),
      record: body.usage,
      tx: tx as never,
    })).resolves.toBeNull();

    // 987,654,321 ticks / 10,000 ticks-per-micro = 98,765.4321 → ceil 98,766.
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        allowanceCostUsdMicros: 98_766n,
        allowanceCounted: true,
        allowancePricingVersion: "xai-x-search-pricing-2026-07-23",
      }),
      where: {
        allowanceAccountedAt: null,
        id: "turn_xai_search_00000000000000000000000000000000.attempt-1",
      },
    }));
    // The period spend increment fires exactly once, carrying the exact
    // ceiled cost.
    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(countPeriodMetadataUpdateCalls(tx)).toBe(1);
    const [spendSql, ...spendParams] = executeRaw.mock.calls[0] ?? [];
    const spendSqlText = Array.isArray(spendSql) ? spendSql.join("") : String(spendSql);
    expect(spendSqlText).toContain('UPDATE "hosted_ai_usage_period"');
    expect(spendSqlText).toContain('"spent_usd_micros" = "spent_usd_micros" +');
    expect(spendParams[0]).toBe(98_766n);
  });

  it("rejects the xAI wire payload instead of booking free usage when cost ticks are missing or invalid", async () => {
    // Missing cost ticks: the record parses at the route boundary, but
    // pricing throws before any usage-row claim or period spend, so the
    // transaction rolls back rather than accruing the call for free.
    const missingTicks = cloneHostedXaiSearchUsageWireBody();
    delete missingTicks.usage.rawUsageJson.cost_in_usd_ticks;
    const body = parseHostedRuntimeUsageRecordRequest(missingTicks);

    const updateMany = vi.fn(async () => ({ count: 1 }));
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      executeRaw,
      hostedAiUsageUpdateMany: updateMany,
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-29T12:00:05.000Z"),
      record: body.usage,
      tx: tx as never,
    })).rejects.toThrow("pricing is missing");
    expect(updateMany).not.toHaveBeenCalled();
    expect(countPeriodMetadataUpdateCalls(tx)).toBe(0);
    expect(usageCreditMocks.settleHostedUsageCreditForUsageTx).not.toHaveBeenCalled();

    // Non-integer cost ticks never reach accounting at all: the route-level
    // record parse rejects the row.
    const fractionalTicks = cloneHostedXaiSearchUsageWireBody();
    fractionalTicks.usage.rawUsageJson.cost_in_usd_ticks = 3_775.6;
    expect(() => parseHostedRuntimeUsageRecordRequest(fractionalTicks)).toThrow(
      "rawUsageJson.cost_in_usd_ticks must be a non-negative integer",
    );
  });

  it("throws after a credit debit when the locked period spend row is lost", async () => {
    const tx = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 0),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      spentUsdMicros: 6_399_948n,
      usageCreditBalanceUsdMicros: 5_000n,
      usageCreditLedgerVersion: 7n,
    });
    usageCreditMocks.settleHostedUsageCreditForUsageTx.mockResolvedValueOnce({
      absorbedUsdMicros: 0n,
      balanceUsdMicros: 3_715n,
      debitedUsdMicros: 1285n,
      ledgerVersion: 8n,
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-29T12:00:05.000Z"),
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).rejects.toThrow(
      "Hosted AI usage allowance period spend lost its locked row.",
    );

    expect(usageCreditMocks.settleHostedUsageCreditForUsageTx)
      .toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        debitUsdMicros: 1285n,
        sourceUsageId: "turn_123.attempt-1",
      }));
  });

  it("absorbs provider crossing overshoot after consuming available purchased credit", async () => {
    const tx = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      spentUsdMicros: 6_399_948n,
      usageCreditBalanceUsdMicros: 500n,
      usageCreditLedgerVersion: 4n,
    });
    usageCreditMocks.settleHostedUsageCreditForUsageTx.mockResolvedValueOnce({
      absorbedUsdMicros: 207n,
      balanceUsdMicros: 0n,
      debitedUsdMicros: 500n,
      ledgerVersion: 5n,
    });
    const now = new Date("2026-03-29T12:00:05.000Z");

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now,
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).resolves.toMatchObject({
      crossedAt: now,
      sourceUsageId: "turn_123.attempt-1",
      usageCreditLedgerVersion: 5n,
    });

    expect(usageCreditMocks.settleHostedUsageCreditForUsageTx).toHaveBeenCalledWith(
      expect.objectContaining({
        debitUsdMicros: 1285n,
      }),
    );
  });

  it("accounts usage against the record's allowance period without returning notice data before crossing", async () => {
    const tx = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-04-01T00:00:00.000Z"),
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).resolves.toBeNull();

    expect(countPeriodMetadataUpdateCalls(tx)).toBe(1);
  });

  it("returns a limit-notice candidate when the spend update crosses the period limit", async () => {
    const tx = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      spentUsdMicros: 6_399_948n,
    });
    const now = new Date("2026-03-29T12:00:05.000Z");

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now,
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).resolves.toEqual({
      crossedAt: now,
      memberId: "member_123",
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      planResetAt: null,
      sourceUsageId: "turn_123.attempt-1",
      usageCreditLedgerVersion: 0n,
      userNotice: expect.objectContaining({
        code: "pulse_upgrade_edge",
        message: expect.any(String),
      }),
    });
  });

  it("returns the post-settlement denial on both the crossing charge and its replay", async () => {
    const now = new Date("2026-03-29T12:00:05.000Z");
    const crossingTx = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      spentUsdMicros: 6_399_948n,
    });

    await expect(settleHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now,
      record: BASE_USAGE_RECORD,
      tx: crossingTx as never,
    })).resolves.toMatchObject({
      limitNoticeCandidate: {
        sourceUsageId: "turn_123.attempt-1",
      },
      platformAiUsageAllowedAfter: false,
    });

    const replayTx = createAllowanceTx({
      blockedAt: now,
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 0 })),
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
    });
    await expect(settleHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now,
      record: BASE_USAGE_RECORD,
      tx: replayTx as never,
    })).resolves.toEqual({
      limitNoticeCandidate: null,
      platformAiUsageAllowedAfter: false,
    });
  });

  it("does not return new notice candidates for concurrent spend after capacity is already zero", async () => {
    const blockedAt = new Date("2026-03-29T11:59:00.000Z");
    const records = [
      BASE_USAGE_RECORD,
      {
        ...BASE_USAGE_RECORD,
        providerRequestId: "req_124",
        turnId: "turn_124",
        usageId: "turn_124.attempt-1",
      },
    ] satisfies AssistantUsageRecord[];

    await expect(Promise.all(records.map(async (record) => {
      const tx = createAllowanceTx({
        blockedAt,
        executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
        hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
        spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      });
      return await accountHostedAiUsageForAllowanceTx({
        memberId: "member_123",
        now: new Date("2026-03-29T12:00:05.000Z"),
        record,
        tx: tx as never,
      });
    }))).resolves.toEqual([null, null]);
  });

  it("forgives usage predating a paid reset without reconstructing the retired trial window", async () => {
    const trialStart = new Date("2026-03-01T00:00:00.000Z");
    const trialEnd = new Date("2026-03-08T00:00:00.000Z");
    const paidPeriodEnd = new Date("2026-04-08T00:00:00.000Z");
    const resetAt = new Date("2026-03-08T00:00:02.000Z");
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      billingPhase: "paid",
      billingPlanCode: "launch_monthly",
      billingRefUpdatedAt: resetAt,
      checkoutOffer: "pulse_trial_7d",
      executeRaw,
      hostedAiUsageUpdateMany: updateMany,
      periodEnd: paidPeriodEnd,
      periodStart: trialEnd,
      pulseTrialPolicyVersion: "pulse-trial-2026-06-30-v2",
      pulseTrialRedeemedAt: trialStart,
      spentUsdMicros: 0n,
      trialEndsAt: trialEnd,
      trialStartedAt: trialStart,
    });
    const record = {
      ...BASE_USAGE_RECORD,
      occurredAt: "2026-03-07T23:59:59.000Z",
    } satisfies AssistantUsageRecord;

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-08T00:00:05.000Z"),
      record,
      tx: tx as never,
    })).resolves.toBeNull();

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        allowanceCounted: false,
        allowancePeriodEnd: new Date("2026-04-01T00:00:00.000Z"),
        allowancePeriodStart: trialEnd,
        allowancePricingSnapshotJson: expect.objectContaining({
          allowanceDisposition: "forgiven_plan_reset",
          planResetAt: resetAt.toISOString(),
        }),
      }),
    }));
    expect(tx.hostedAiUsagePeriod.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          memberId: "member_123",
          periodEnd: new Date("2026-04-01T00:00:00.000Z"),
          periodStart: trialStart,
        }),
        skipDuplicates: true,
      }),
    );
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("charges usage started after an early trial conversion", async () => {
    const trialStart = new Date("2026-03-01T00:00:00.000Z");
    const trialEnd = new Date("2026-03-08T00:00:00.000Z");
    const resetAt = new Date("2026-03-05T12:00:00.000Z");
    const paidPeriodEnd = new Date("2026-04-05T12:00:00.000Z");
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      billingPhase: "paid",
      billingPlanCode: "launch_monthly",
      billingRefUpdatedAt: resetAt,
      checkoutOffer: "pulse_trial_7d",
      executeRaw,
      hostedAiUsageUpdateMany: updateMany,
      periodEnd: paidPeriodEnd,
      periodStart: resetAt,
      planResetAt: resetAt,
      pulseTrialPolicyVersion: "pulse-trial-2026-06-30-v2",
      pulseTrialRedeemedAt: trialStart,
      spentUsdMicros: 0n,
      trialEndsAt: trialEnd,
      trialStartedAt: trialStart,
    });
    const record = {
      ...BASE_USAGE_RECORD,
      occurredAt: "2026-03-06T00:00:00.000Z",
    } satisfies AssistantUsageRecord;

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-06T00:00:05.000Z"),
      record,
      tx: tx as never,
    })).resolves.toBeNull();

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        allowanceCounted: true,
        allowancePeriodEnd: paidPeriodEnd,
        allowancePeriodStart: resetAt,
      }),
    }));
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it("returns a fresh notice candidate when replenished credit is consumed", async () => {
    const tx = createAllowanceTx({
      blockedAt: null,
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      usageCreditBalanceUsdMicros: 500n,
      usageCreditLedgerVersion: 8n,
    });
    usageCreditMocks.settleHostedUsageCreditForUsageTx.mockResolvedValueOnce({
      absorbedUsdMicros: 259n,
      balanceUsdMicros: 0n,
      debitedUsdMicros: 500n,
      ledgerVersion: 9n,
    });
    const record = {
      ...BASE_USAGE_RECORD,
      providerRequestId: "req_post_topup",
      turnId: "turn_post_topup",
      usageId: "turn_post_topup.attempt-1",
    } satisfies AssistantUsageRecord;
    const now = new Date("2026-03-29T12:30:05.000Z");

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now,
      record,
      tx: tx as never,
    })).resolves.toMatchObject({
      crossedAt: now,
      sourceUsageId: "turn_post_topup.attempt-1",
      usageCreditLedgerVersion: 9n,
    });
  });

  it("returns a neutral retryable notice for a thread-container crossing", async () => {
    const tx = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      spentUsdMicros: 4_499_948n,
      threadContainerLimitUsdMicros: 4_500_000n,
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-29T12:00:05.000Z"),
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).resolves.toMatchObject({
      userNotice: {
        code: "thread_usage_limit_reached",
        message: expect.not.stringContaining("https://"),
      },
    });
  });

  it("accounts a thread crossing 20% remaining without creating a notice", async () => {
    const tx = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
      spentUsdMicros: 3_599_948n,
      threadContainerLimitUsdMicros: 4_500_000n,
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-29T12:00:05.000Z"),
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).resolves.toBeNull();
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
  });

  it("accounts a worker-built transcription record with duration pricing", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      executeRaw,
      hostedAiUsageUpdateMany: updateMany,
    });
    // The exact record shape the worker egress intercept produces (null token
    // columns, workers-ai provider, whisper model). Only occurredAt is pinned
    // so the record lands in the mocked billing period.
    const record = {
      ...buildHostedTranscriptionUsageRecord({
        audioBytes: 1_048_576,
        durationMs: 2_940,
        memberId: "member_123",
        model: "@cf/openai/whisper-large-v3-turbo",
        occurredAt: "2026-03-29T12:00:00.000Z",
      }),
      occurredAt: "2026-03-29T12:00:00.000Z",
    };

    await accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-03-29T12:00:05.000Z"),
      record,
      tx: tx as never,
    });

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        allowanceAccountedAt: new Date("2026-03-29T12:00:05.000Z"),
        allowanceCostUsdMicros: 25n,
        allowanceCounted: true,
        allowancePeriodEnd: new Date("2026-04-01T00:00:00.000Z"),
        allowancePeriodStart: new Date("2026-03-01T00:00:00.000Z"),
        allowancePricingSnapshotJson: expect.objectContaining({
          audio: {
            durationMs: "2940",
            usdMicrosPerAudioMinute: "510",
          },
          model: "@cf/openai/whisper-large-v3-turbo",
        }),
        allowancePricingVersion: "workers-ai-audio-pricing-2026-06-12",
      }),
      where: {
        allowanceAccountedAt: null,
        id: record.usageId,
      },
    }));
    expect(countPeriodMetadataUpdateCalls(tx)).toBe(1);
  });

  it("blocks the allowance period when image provider usage pricing basis is missing", async () => {
    for (const record of buildMalformedOpenAiImageUsageRecords()) {
      const updateMany = vi.fn(async () => ({ count: 1 }));
      const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
      const tx = createAllowanceTx({
        executeRaw,
        hostedAiUsageUpdateMany: updateMany,
      });

      const notice = await accountHostedAiUsageForAllowanceTx({
        memberId: "member_123",
        record,
        tx: tx as never,
      });

      expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          allowanceCostUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
          allowanceCounted: true,
          allowancePricingSnapshotJson: expect.objectContaining({
            blockCostUsdMicros: "6400000",
            reason: "missing_provider_usage_tokens",
            schema: "murph.hosted-ai-usage-allowance-malformed.v1",
            tokenPricingBasis: "standard",
          }),
          allowancePricingVersion: "openai-image-api-malformed-usage-block-2026-07-08",
        }),
      }));
      expect(countPeriodMetadataUpdateCalls(tx)).toBe(1);
      expect(notice).toMatchObject({
        memberId: "member_123",
        sourceUsageId: record.usageId,
      });
    }
  });

  it("blocks the allowance period when image provider usage buckets are inconsistent", async () => {
    for (const record of buildInconsistentOpenAiImageUsageRecords()) {
      const updateMany = vi.fn(async () => ({ count: 1 }));
      const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
      const tx = createAllowanceTx({
        executeRaw,
        hostedAiUsageUpdateMany: updateMany,
      });

      await accountHostedAiUsageForAllowanceTx({
        memberId: "member_123",
        record,
        tx: tx as never,
      });

      expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          allowanceCostUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
          allowanceCounted: true,
          allowancePricingSnapshotJson: expect.objectContaining({
            blockCostUsdMicros: "6400000",
            reason: "inconsistent_provider_usage_tokens",
            schema: "murph.hosted-ai-usage-allowance-malformed.v1",
          }),
          allowancePricingVersion: "openai-image-api-malformed-usage-block-2026-07-08",
        }),
      }));
      expect(countPeriodMetadataUpdateCalls(tx)).toBe(1);
    }
  });

  it("blocks the allowance period when image input detail buckets are missing", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      executeRaw,
      hostedAiUsageUpdateMany: updateMany,
    });

    await accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      record: buildAggregateOnlyOpenAiImageUsageRecord(),
      tx: tx as never,
    });

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        allowanceCostUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        allowanceCounted: true,
        allowancePricingSnapshotJson: expect.objectContaining({
          blockCostUsdMicros: "6400000",
          reason: "missing_provider_usage_tokens",
          schema: "murph.hosted-ai-usage-allowance-malformed.v1",
        }),
        allowancePricingVersion: "openai-image-api-malformed-usage-block-2026-07-08",
      }),
    }));
    expect(countPeriodMetadataUpdateCalls(tx)).toBe(1);
  });

  it("does not update period metadata again when allowanceAccountedAt was already set", async () => {
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      executeRaw,
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 0 })),
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      record: BASE_USAGE_RECORD,
      tx: tx as never,
    })).resolves.toBeNull();

    expect(countPeriodMetadataUpdateCalls(tx)).toBe(0);
  });

  it("uses Family-sponsored allowance instead of direct starter state", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      billingPhase: "trial",
      checkoutOffer: "pulse_trial_7d",
      executeRaw,
      familyAccessActive: true,
      hostedAiUsageUpdateMany: updateMany,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      pulseTrialPolicyVersion: "pulse-trial-2026-05-05-v1",
      trialEndsAt: new Date("2026-04-08T12:00:00.000Z"),
      trialStartedAt: new Date("2026-04-01T12:00:00.000Z"),
    });

    await accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-04-09T12:00:05.000Z"),
      record: {
        ...BASE_USAGE_RECORD,
        occurredAt: "2026-04-09T12:00:01.000Z",
      },
      tx: tx as never,
    });

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        allowanceAccountedAt: new Date("2026-04-09T12:00:05.000Z"),
        allowanceCostUsdMicros: 1337n,
        allowanceCounted: true,
        allowancePeriodEnd: new Date("2026-05-01T00:00:00.000Z"),
        allowancePeriodStart: new Date("2026-04-01T00:00:00.000Z"),
        allowancePricingVersion: "openai-api-pricing-2026-08-21-gpt-5.6-standard",
      }),
    }));
    expect(countPeriodMetadataUpdateCalls(tx)).toBe(1);
  });

  it("uses a Family calendar period while the sponsor period projection is missing", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      billingPhase: "trial",
      checkoutOffer: "pulse_trial_7d",
      executeRaw,
      familyAccessActive: true,
      familyPeriodEnd: null,
      familyPeriodStart: null,
      hostedAiUsageUpdateMany: updateMany,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      pulseTrialPolicyVersion: "pulse-trial-2026-05-05-v1",
      trialEndsAt: new Date("2026-04-08T12:00:00.000Z"),
      trialStartedAt: new Date("2026-04-01T12:00:00.000Z"),
    });

    await accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      now: new Date("2026-04-09T12:00:05.000Z"),
      record: {
        ...BASE_USAGE_RECORD,
        occurredAt: "2026-04-09T12:00:01.000Z",
      },
      tx: tx as never,
    });

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        allowanceAccountedAt: new Date("2026-04-09T12:00:05.000Z"),
        allowanceCostUsdMicros: 1337n,
        allowanceCounted: true,
        allowancePeriodEnd: new Date("2026-05-01T00:00:00.000Z"),
        allowancePeriodStart: new Date("2026-04-01T00:00:00.000Z"),
        allowancePricingVersion: "openai-api-pricing-2026-08-21-gpt-5.6-standard",
      }),
    }));
    expect(tx.hostedAiUsagePeriod.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        billingPlanCode: "launch_monthly",
        limitUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
        memberId: "member_123",
        periodEnd: new Date("2026-05-01T00:00:00.000Z"),
        periodStart: new Date("2026-04-01T00:00:00.000Z"),
      }),
    }));
    expect(countPeriodMetadataUpdateCalls(tx)).toBe(1);
  });

  it("does not update period metadata for member credentials", async () => {
    const executeRaw = vi.fn<AllowanceExecuteRaw>(async () => 1);
    const tx = createAllowanceTx({
      executeRaw,
      hostedAiUsageUpdateMany: vi.fn(async () => ({ count: 1 })),
    });

    await expect(accountHostedAiUsageForAllowanceTx({
      memberId: "member_123",
      record: {
        ...BASE_USAGE_RECORD,
        credentialSource: "member",
      },
      tx: tx as never,
    })).resolves.toBeNull();

    expect(countPeriodMetadataUpdateCalls(tx)).toBe(0);
  });
});

function countPeriodMetadataUpdateCalls(tx: { $executeRaw: ReturnType<typeof vi.fn> }): number {
  return tx.$executeRaw.mock.calls.filter(([sql]) => {
    const sqlText = Array.isArray(sql) ? sql.join("") : String(sql);
    return sqlText.includes('UPDATE "hosted_ai_usage_period"')
      && sqlText.includes('"last_usage_at"');
  }).length;
}

describe("reconcileHostedAiUsageGateForBillingModeChangeTx", () => {
  const periodStart = new Date(0);
  const periodEnd = new Date("2099-12-31T23:59:59.999Z");
  const now = new Date("2026-07-09T12:00:00.000Z");

  it("creates a missing structural period for starter usage", async () => {
    const tx = createGatePrisma({
      billingPhase: "trial",
      checkoutOffer: "pulse_trial_7d",
      findUniquePeriod: null,
      periodEnd,
      periodStart,
      spentUsdMicros: 0n,
      usageCreditBalanceUsdMicros: 4_500_000n,
      usageCreditLedgerVersion: 1n,
    });

    await expect(reconcileHostedAiUsageGateForBillingModeChangeTx({
      memberId: "member_123",
      now,
      tx: tx as never,
    })).resolves.toBeUndefined();

    expect(tx.hostedAiUsagePeriod.createMany).toHaveBeenCalledWith({
      data: {
        billingPlanCode: "launch_monthly",
        highestBillingPlanCode: "launch_monthly",
        limitUsdMicros: 0n,
        memberId: "member_123",
        periodEnd,
        periodStart,
        spentUsdMicros: 0n,
      },
      skipDuplicates: true,
    });
    expect(tx.hostedAiUsagePeriod.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          billingPlanCode: "launch_monthly",
          limitUsdMicros: 0n,
          periodEnd,
        }),
      }),
    );
  });

  it("repairs starter-owned period fields while preserving spend and block state", async () => {
    const stalePeriodEnd = new Date("2026-07-09T12:00:00.000Z");
    const blockedAt = new Date("2026-07-08T12:00:00.000Z");
    const update = vi.fn(async (args: {
      data: {
        billingPlanCode: string;
        blockedAt: Date | null;
        highestBillingPlanCode: string;
        limitUsdMicros: bigint;
        periodEnd: Date;
      };
    }) => ({
      billingPlanCode: args.data.billingPlanCode,
      blockedAt: args.data.blockedAt,
      highestBillingPlanCode: args.data.highestBillingPlanCode,
      limitUsdMicros: args.data.limitUsdMicros,
      periodEnd: args.data.periodEnd,
      periodStart,
      planResetAt: null,
      spentUsdMicros: 4_500_000n,
    }));
    const tx = createGatePrisma({
      billingPhase: "trial",
      checkoutOffer: "pulse_trial_7d",
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        blockedAt,
        limitUsdMicros: 4_500_000n,
        periodEnd: stalePeriodEnd,
        periodStart,
        spentUsdMicros: 4_500_000n,
      },
      periodEnd,
      periodStart,
      spentUsdMicros: 4_500_000n,
      update,
      usageCreditBalanceUsdMicros: 0n,
      usageCreditLedgerVersion: 2n,
    });

    await expect(reconcileHostedAiUsageGateForBillingModeChangeTx({
      memberId: "member_123",
      now,
      tx: tx as never,
    })).resolves.toBeUndefined();

    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: {
        billingPlanCode: "launch_monthly",
        blockedAt,
        highestBillingPlanCode: "launch_monthly",
        limitUsdMicros: 0n,
        periodEnd,
        updatedAt: now,
      },
    }));
    const data = update.mock.calls[0]?.[0].data;
    expect(data).not.toHaveProperty("spentUsdMicros");
    expect(data).not.toHaveProperty("periodStart");
  });
});

describe("resolveHostedAiUsageGate", () => {
  it("reads period state under the row lock without a separate period lookup", async () => {
    const prisma = createGatePrisma({ spentUsdMicros: 100n });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({ allowed: true, spentUsdMicros: 100n });

    const lockedReads = prisma.$queryRaw.mock.calls.filter(([sql]) =>
      sql.join("?").includes('FROM "hosted_ai_usage_period"')
    );
    expect(lockedReads).toHaveLength(1);
    expect(lockedReads[0]?.[0].join("?")).toContain('AS "spentUsdMicros"');
    expect(lockedReads[0]?.[0].join("?")).toContain("FOR UPDATE");
    expect(prisma.hostedAiUsagePeriod.findUnique).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.createMany).toHaveBeenCalledTimes(1);
  });

  it("fails closed if the locked period read unexpectedly finds no row", async () => {
    const prisma = createGatePrisma({
      queryRaw: vi.fn(async () => []),
      spentUsdMicros: 0n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).rejects.toThrow();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
  });

  it("allows active members while recorded spend is below the period limit", async () => {
    const prisma = createGatePrisma({
      spentUsdMicros: 5_400_000n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: 1_000_000n,
      spentUsdMicros: 5_400_000n,
    });
  });

  it("blocks active members when the combined allowance reaches zero", async () => {
    const prisma = createGatePrisma({
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      userNotice: {
        code: "pulse_upgrade_edge",
        message: expect.not.stringContaining("addUsage=true"),
      },
      reason: "ai_usage_limit_exceeded",
      retryAfter: new Date("2026-04-01T00:00:00.000Z"),
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      usageCreditBalanceUsdMicros: 0n,
      usageCreditLedgerVersion: 0n,
    });
  });

  it("routes an exhausted Max member to the stable Settings recovery handoff", async () => {
    const prisma = createGatePrisma({
      billingPlanCode: "launch_max_monthly",
      limitUsdMicros: DIRECT_MAX_ALLOWANCE_USD_MICROS,
      spentUsdMicros: DIRECT_MAX_ALLOWANCE_USD_MICROS,
    });

    const decision = await resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    });

    expect(decision).toMatchObject({
      allowed: false,
      billingPlanCode: "launch_max_monthly",
      reason: "ai_usage_limit_exceeded",
      userNotice: {
        code: "max_usage_limit_reached",
        message: expect.any(String),
      },
    });
    if (decision.allowed || !decision.userNotice) {
      throw new Error("Expected exhausted Max usage to return a user notice");
    }
    expect(decision.userNotice.message).toContain(
      "https://www.withmurph.ai/settings?usageRecovery=true#subscription",
    );
    expect(decision.userNotice.message).not.toMatch(/Pulse|Edge|addUsage=true/iu);
  });

  it("gives an exhausted group gate the deterministic refill admission seam before denial", async () => {
    const now = new Date("2026-03-29T12:00:00.000Z");
    const prisma = createGatePrisma({
      limitUsdMicros: 4_500_000n,
      spentUsdMicros: 4_500_000n,
      threadContainerLimitUsdMicros: 4_500_000n,
    });
    usageCreditMocks.admitHostedGroupSponsorshipRefillTx.mockResolvedValue({
      authorizationId: "hgsa_abcdefghijklmnop",
      purchaseId: "hucp_deterministic_refill",
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now,
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      allowanceSource: "thread_container",
      reason: "ai_usage_limit_exceeded",
    });

    expect(usageCreditMocks.admitHostedGroupSponsorshipRefillTx)
      .toHaveBeenCalledTimes(1);
    expect(usageCreditMocks.admitHostedGroupSponsorshipRefillTx)
      .toHaveBeenCalledWith({
        beneficiaryMemberId: "member_123",
        capacityState: "exhausted",
        now,
        tx: prisma,
      });
  });

  it("allows base-exhausted members while purchased credit remains", async () => {
    const blockedAt = new Date("2026-03-29T11:00:00.000Z");
    const update = vi.fn(async (args?: unknown) => {
      void args;
      return undefined;
    });
    const prisma = createGatePrisma({
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        blockedAt,
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        periodEnd: new Date("2026-04-01T00:00:00.000Z"),
        periodStart: new Date("2026-03-01T00:00:00.000Z"),
        spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      },
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      update,
      usageCreditBalanceUsdMicros: 2_500_000n,
      usageCreditLedgerVersion: 9n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      remainingUsdMicros: 2_500_000n,
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      usageCreditBalanceUsdMicros: 2_500_000n,
      usageCreditLedgerVersion: 9n,
    });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        blockedAt: null,
      }),
    }));
  });

  it("adds purchased credit to remaining included capacity", async () => {
    const prisma = createGatePrisma({
      spentUsdMicros: 5_400_000n,
      usageCreditBalanceUsdMicros: 3_000_000n,
      usageCreditLedgerVersion: 6n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      remainingUsdMicros: 4_000_000n,
      usageCreditBalanceUsdMicros: 3_000_000n,
      usageCreditLedgerVersion: 6n,
    });
  });

  it("starts a fresh calendar allowance period automatically after the previous month ends", async () => {
    const nextPeriodStart = new Date("2026-05-01T00:00:00.000Z");
    const nextPeriodEnd = new Date("2026-06-01T00:00:00.000Z");
    const prisma = createGatePrisma({
      aggregate: vi.fn(async () => ({
        _max: {
          occurredAt: null,
        },
        _sum: {
          allowanceCostUsdMicros: null,
        },
      })),
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        periodEnd: nextPeriodEnd,
        periodStart: nextPeriodStart,
        spentUsdMicros: 0n,
      },
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: nextPeriodStart,
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      periodEnd: nextPeriodEnd,
      periodStart: nextPeriodStart,
      remainingUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        memberId: "member_123",
        periodEnd: nextPeriodEnd,
        periodStart: nextPeriodStart,
        spentUsdMicros: 0n,
      }),
      skipDuplicates: true,
    }));
  });

  it("uses the Edge usage limit notice when an Edge member is over limit", async () => {
    const prisma = createGatePrisma({
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      userNotice: {
        code: "edge_usage_limit_reached",
        message: expect.not.stringContaining("addUsage=true"),
      },
    });
  });

  it("keeps Edge allowance while a Pulse switch is only scheduled locally", async () => {
    const prisma = createGatePrisma({
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      scheduledBillingEffectiveAt: new Date("2026-04-01T00:00:00.000Z"),
      scheduledBillingPlanCode: "launch_monthly",
      spentUsdMicros: 15_000_000n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: 1_000_000n,
    });
  });

  it("uses Pulse allowance only after subscription reconciliation writes Pulse as current plan", async () => {
    const prisma = createGatePrisma({
      billingPlanCode: "launch_monthly",
      limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 5_400_000n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_monthly",
      limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: 1_000_000n,
    });
  });

  it("uses non-expiring starter credit regardless of legacy trial timestamps", async () => {
    const prisma = createGatePrisma({
      billingPhase: "trial",
      checkoutOffer: "pulse_trial_7d",
      limitUsdMicros: 0n,
      periodEnd: new Date("2099-12-31T23:59:59.999Z"),
      periodStart: new Date(0),
      spentUsdMicros: 2_000_000n,
      trialEndsAt: new Date("2026-04-02T12:00:00.000Z"),
      trialStartedAt: new Date("2026-03-19T12:00:00.000Z"),
      usageCreditBalanceUsdMicros: 2_500_000n,
      usageCreditLedgerVersion: 2n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      allowanceSource: "direct_starter",
      billingPlanCode: "launch_monthly",
      limitUsdMicros: 0n,
      periodEnd: new Date("2099-12-31T23:59:59.999Z"),
      periodStart: new Date(0),
      remainingUsdMicros: 2_500_000n,
      usageCreditBalanceUsdMicros: 2_500_000n,
      usageCreditLedgerVersion: 2n,
    });
  });

  it("routes exhausted non-expiring starter credit to Settings recovery", async () => {
    const prisma = createGatePrisma({
      billingPhase: "trial",
      checkoutOffer: "pulse_trial_7d",
      limitUsdMicros: 0n,
      periodEnd: new Date("2099-12-31T23:59:59.999Z"),
      periodStart: new Date(0),
      spentUsdMicros: 4_500_000n,
      trialEndsAt: new Date("2026-04-02T12:00:00.000Z"),
      trialStartedAt: new Date("2026-03-19T12:00:00.000Z"),
      usageCreditBalanceUsdMicros: 0n,
      usageCreditLedgerVersion: 2n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      allowanceSource: "direct_starter",
      reason: "ai_usage_limit_exceeded",
      userNotice: {
        code: "starter_usage_limit_reached",
        message: expect.stringContaining(
          "https://www.withmurph.ai/settings?usageRecovery=true#subscription",
        ),
      },
    });
  });

  it("opens a fresh paid allowance when an exhausted Starter member begins paying", async () => {
    const paidPeriodStart = new Date("2026-08-09T12:00:00.000Z");
    const paidPeriodEnd = new Date("2026-09-09T12:00:00.000Z");
    const now = new Date("2026-08-09T12:01:00.000Z");
    const prisma = createGatePrisma({
      billingPhase: "paid",
      billingPlanCode: "launch_monthly",
      checkoutOffer: "standard",
      findUniquePeriod: null,
      periodEnd: paidPeriodEnd,
      periodStart: paidPeriodStart,
      spentUsdMicros: 0n,
      usageCreditBalanceUsdMicros: 0n,
      usageCreditLedgerVersion: 2n,
    });

    await expect(reconcileHostedAiUsageGateForBillingModeChangeTx({
      memberId: "member_123",
      now,
      tx: prisma as never,
    })).resolves.toBeUndefined();

    expect(prisma.hostedAiUsagePeriod.createMany).toHaveBeenCalledWith({
      data: {
        billingPlanCode: "launch_monthly",
        highestBillingPlanCode: "launch_monthly",
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        memberId: "member_123",
        periodEnd: paidPeriodEnd,
        periodStart: paidPeriodStart,
        spentUsdMicros: 0n,
      },
      skipDuplicates: true,
    });
  });

  it("allows Family-sponsored members regardless of legacy direct trial timestamps", async () => {
    const prisma = createGatePrisma({
      billingPhase: "trial",
      checkoutOffer: "pulse_trial_7d",
      familyAccessActive: true,
      findUniquePeriod: null,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      pulseTrialPolicyVersion: "pulse-trial-2026-05-05-v1",
      spentUsdMicros: 0n,
      trialEndsAt: new Date("2026-04-08T12:00:00.000Z"),
      trialStartedAt: new Date("2026-04-01T12:00:00.000Z"),
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-09T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_monthly",
      limitUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      remainingUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });
    expect(prisma.hostedAiUsagePeriod.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        billingPlanCode: "launch_monthly",
        memberId: "member_123",
        periodEnd: new Date("2026-05-01T00:00:00.000Z"),
        periodStart: new Date("2026-04-01T00:00:00.000Z"),
      }),
    }));
  });

  it("uses the sponsored member's exact Edge allowance", async () => {
    const prisma = createGatePrisma({
      billingStatus: HostedBillingStatus.not_started,
      familyAccessActive: true,
      familyPlanCode: "edge",
      findUniquePeriod: null,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      spentUsdMicros: 0n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-09T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: FAMILY_EDGE_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: FAMILY_EDGE_ALLOWANCE_USD_MICROS,
    });
  });

  it("uses the sponsored member's exact Max allowance", async () => {
    const prisma = createGatePrisma({
      billingStatus: HostedBillingStatus.not_started,
      familyAccessActive: true,
      familyPlanCode: "max",
      findUniquePeriod: null,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      spentUsdMicros: 0n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-09T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_max_monthly",
      limitUsdMicros: FAMILY_MAX_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: FAMILY_MAX_ALLOWANCE_USD_MICROS,
    });
  });

  it("uses a calendar period for Family-sponsored members when the group period is missing", async () => {
    const prisma = createGatePrisma({
      billingStatus: HostedBillingStatus.not_started,
      familyAccessActive: true,
      familyPeriodEnd: null,
      familyPeriodStart: null,
      findUniquePeriod: null,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      spentUsdMicros: 0n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-09T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      allowanceSource: "family_sponsored_plan",
      billingPlanCode: "launch_monthly",
      limitUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      remainingUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });
  });

  it("keeps Family sponsorship when the group billing projection is invalid", async () => {
    const prisma = createGatePrisma({
      billingPhase: "trial",
      billingStatus: HostedBillingStatus.canceled,
      checkoutOffer: "pulse_trial_7d",
      familyAccessActive: true,
      familyBillingPlanCode: "launch_monthly",
      findUniquePeriod: null,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      pulseTrialPolicyVersion: "pulse-trial-2026-05-05-v1",
      spentUsdMicros: 0n,
      trialEndsAt: new Date("2026-04-08T12:00:00.000Z"),
      trialStartedAt: new Date("2026-04-01T12:00:00.000Z"),
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-09T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_monthly",
      limitUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      remainingUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });
  });

  it("reports inactive access for canceled legacy trial members", async () => {
    const prisma = createGatePrisma({
      billingPhase: "trial",
      billingStatus: HostedBillingStatus.canceled,
      checkoutOffer: "pulse_trial_7d",
      periodEnd: new Date("2026-04-08T12:00:00.000Z"),
      periodStart: new Date("2026-04-01T12:00:00.000Z"),
      pulseTrialPolicyVersion: "pulse-trial-2026-06-30-v2",
      spentUsdMicros: 0n,
      trialEndsAt: new Date("2026-04-08T12:00:00.000Z"),
      trialStartedAt: new Date("2026-04-01T12:00:00.000Z"),
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-09T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      reason: "hosted_access_inactive",
      retryAfter: new Date("2026-04-09T12:15:00.000Z"),
      userNotice: null,
    });
    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
  });

  it("returns the normal Pulse allowance after a Pulse Trial converts to paid", async () => {
    const prisma = createGatePrisma({
      billingPhase: "paid",
      billingRefUpdatedAt: new Date("2026-04-08T11:59:59.000Z"),
      checkoutOffer: "pulse_trial_7d",
      periodEnd: new Date("2026-05-08T12:00:00.000Z"),
      periodStart: new Date("2026-04-08T12:00:00.000Z"),
      pulseTrialPolicyVersion: "pulse-trial-2026-06-30-v2",
      pulseTrialRedeemedAt: new Date("2026-04-01T12:00:00.000Z"),
      spentUsdMicros: 3_000_000n,
      trialEndsAt: new Date("2026-04-08T12:00:00.000Z"),
      trialStartedAt: new Date("2026-04-01T12:00:00.000Z"),
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_monthly",
      limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      periodEnd: new Date("2026-05-08T12:00:00.000Z"),
      periodStart: new Date("2026-04-08T12:00:00.000Z"),
      remainingUsdMicros: 3_400_000n,
      spentUsdMicros: 3_000_000n,
    });
  });

  it("preserves a legacy fixed Edge limit through its current paid period", async () => {
    const update = vi.fn();
    const prisma = createGatePrisma({
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: 25_000_000n,
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      spentUsdMicros: 17_000_000n,
      update,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: 25_000_000n,
      remainingUsdMicros: 8_000_000n,
      spentUsdMicros: 17_000_000n,
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("starts the following Edge period with the price-derived allowance", async () => {
    const periodStart = new Date("2026-04-01T00:00:00.000Z");
    const periodEnd = new Date("2026-05-01T00:00:00.000Z");
    const prisma = createGatePrisma({
      billingPlanCode: "launch_edge_monthly",
      findUniquePeriod: null,
      periodEnd,
      periodStart,
      spentUsdMicros: 0n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-01T00:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
    });
    expect(prisma.hostedAiUsagePeriod.createMany).toHaveBeenCalledWith({
      data: {
        billingPlanCode: "launch_edge_monthly",
        highestBillingPlanCode: "launch_edge_monthly",
        limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
        memberId: "member_123",
        periodEnd,
        periodStart,
        spentUsdMicros: 0n,
      },
      skipDuplicates: true,
    });
  });

  it("keeps the authoritative cutover when unrelated billing bookkeeping changes later", async () => {
    const planResetAt = new Date("2026-03-29T11:55:00.000Z");
    const prisma = createGatePrisma({
      billingPlanCode: "launch_edge_monthly",
      billingRefBookkeepingUpdatedAt: new Date("2026-03-29T11:59:00.000Z"),
      billingRefUpdatedAt: planResetAt,
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        highestBillingPlanCode: "launch_monthly",
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        periodEnd: new Date("2026-04-01T00:00:00.000Z"),
        periodStart: new Date("2026-03-01T00:00:00.000Z"),
        spentUsdMicros: 6_000_000n,
      },
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      spentUsdMicros: 6_000_000n,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      planResetAt,
      spentUsdMicros: 0n,
    });
  });

  it("fails closed when a legacy row has no historical plan classification", async () => {
    const update = vi.fn(async (args: {
      data: {
        billingPlanCode: string;
        blockedAt: Date | null;
        highestBillingPlanCode: string;
        limitUsdMicros: bigint;
        periodEnd: Date;
      };
    }) => ({
      ...args.data,
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      planResetAt: null,
      spentUsdMicros: 3_000_000n,
    }));
    const prisma = createGatePrisma({
      billingPlanCode: "launch_edge_monthly",
      billingRefUpdatedAt: new Date("2026-03-29T11:59:00.000Z"),
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        highestBillingPlanCode: null,
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        periodEnd: new Date("2026-04-01T00:00:00.000Z"),
        periodStart: new Date("2026-03-01T00:00:00.000Z"),
        spentUsdMicros: 3_000_000n,
      },
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      spentUsdMicros: 3_000_000n,
      update,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      planResetAt: null,
      spentUsdMicros: 3_000_000n,
    });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        highestBillingPlanCode: "launch_edge_monthly",
      }),
    }));
    const updateData = (update.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    }).data;
    expect(updateData).not.toHaveProperty("planResetAt");
    expect(updateData).not.toHaveProperty("spentUsdMicros");
  });

  it("does not reset an ordinary paid Pulse allowance change", async () => {
    const periodStart = new Date("2026-04-08T12:00:00.000Z");
    const periodEnd = new Date("2026-05-08T12:00:00.000Z");
    const update = vi.fn(async (args: {
      data: {
        billingPlanCode: string;
        blockedAt: Date | null;
        limitUsdMicros: bigint;
        periodEnd: Date;
        spentUsdMicros?: bigint;
      };
    }) => ({
      billingPlanCode: args.data.billingPlanCode,
      blockedAt: args.data.blockedAt,
      limitUsdMicros: args.data.limitUsdMicros,
      periodEnd: args.data.periodEnd,
      periodStart,
      spentUsdMicros: args.data.spentUsdMicros ?? 4_000_000n,
    }));
    const prisma = createGatePrisma({
      billingPhase: "paid",
      checkoutOffer: "pulse_trial_7d",
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        limitUsdMicros: 4_500_000n,
        periodEnd,
        periodStart,
        spentUsdMicros: 4_000_000n,
      },
      periodEnd,
      periodStart,
      pulseTrialPolicyVersion: "pulse-trial-2026-06-30-v2",
      pulseTrialRedeemedAt: new Date("2026-04-01T12:00:00.000Z"),
      spentUsdMicros: 4_000_000n,
      trialEndsAt: periodStart,
      trialStartedAt: new Date("2026-04-01T12:00:00.000Z"),
      update,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-09T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_monthly",
      limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: 2_400_000n,
      spentUsdMicros: 4_000_000n,
    });
    const updateData = (update.mock.calls[0]?.[0] as {
      data?: Record<string, unknown>;
    } | undefined)?.data;
    expect(updateData).not.toHaveProperty("spentUsdMicros");
  });

  it.each([
    {
      billingPlanCode: "launch_monthly",
      familyPlanCode: "pulse" as const,
      legacyLimitUsdMicros: 10_000_000n,
      resolvedLimitUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 6_000_000n,
    },
    {
      billingPlanCode: "launch_edge_monthly",
      familyPlanCode: "edge" as const,
      legacyLimitUsdMicros: 25_000_000n,
      resolvedLimitUsdMicros: FAMILY_EDGE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 16_000_000n,
    },
  ])(
    "reconciles direct $familyPlanCode legacy capacity at the Family billing-mode handoff",
    async ({
      billingPlanCode,
      familyPlanCode,
      legacyLimitUsdMicros,
      resolvedLimitUsdMicros,
      spentUsdMicros,
    }) => {
      const now = new Date("2026-03-29T12:00:00.000Z");
      const periodStart = new Date("2026-03-01T00:00:00.000Z");
      const periodEnd = new Date("2026-04-01T00:00:00.000Z");
      const update = vi.fn(async (args: {
        data: {
          billingPlanCode: string;
          blockedAt: Date | null;
          limitUsdMicros: bigint;
          periodEnd: Date;
        };
      }) => ({
        billingPlanCode: args.data.billingPlanCode,
        blockedAt: args.data.blockedAt,
        limitUsdMicros: args.data.limitUsdMicros,
        periodEnd: args.data.periodEnd,
        periodStart,
        spentUsdMicros,
      }));
      const tx = createGatePrisma({
        billingPlanCode,
        billingStatus: HostedBillingStatus.not_started,
        familyAccessActive: true,
        familyPlanCode,
        limitUsdMicros: legacyLimitUsdMicros,
        periodEnd,
        periodStart,
        spentUsdMicros,
        update,
      });

      await expect(reconcileHostedAiUsageGateForBillingModeChangeTx({
        memberId: "member_123",
        now,
        tx: tx as never,
      })).resolves.toBeUndefined();

      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          billingPlanCode,
          blockedAt: now,
          limitUsdMicros: resolvedLimitUsdMicros,
          periodEnd,
        }),
      }));
      const updateData =
        (update.mock.calls[0]?.[0] as { data?: Record<string, unknown> } | undefined)
          ?.data;
      expect(updateData).not.toHaveProperty("spentUsdMicros");
    },
  );

  it("uses billing-period counter without aggregating historical usage rows", async () => {
    const aggregate = vi.fn(async () => ({
      _max: {
        occurredAt: new Date("2026-04-20T12:00:00.000Z"),
      },
      _sum: {
        allowanceCostUsdMicros: 11_000_000n,
      },
    }));
    const update = vi.fn(async (args?: unknown) => {
      void args;
      return undefined;
    });
    const prisma = createGatePrisma({
      aggregate,
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        periodEnd: new Date("2026-05-15T00:00:00.000Z"),
        periodStart: new Date("2026-04-15T00:00:00.000Z"),
        spentUsdMicros: 11_000_000n,
      },
      periodEnd: new Date("2026-05-15T00:00:00.000Z"),
      periodStart: new Date("2026-04-15T00:00:00.000Z"),
      spentUsdMicros: 5_000_000n,
      update,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      periodEnd: new Date("2026-05-15T00:00:00.000Z"),
      periodStart: new Date("2026-04-15T00:00:00.000Z"),
      reason: "ai_usage_limit_exceeded",
      spentUsdMicros: 11_000_000n,
    });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    const queryRawSql = prisma.$queryRaw.mock.calls.map(([sql]) =>
      Array.isArray(sql) ? sql.join("") : String(sql)
    );
    expect(queryRawSql[0]).toContain('FROM "hosted_member"');
    expect(queryRawSql[0]).toContain("FOR UPDATE");
    expect(queryRawSql[1]).toContain('FROM "hosted_ai_usage_period"');
    expect(queryRawSql[1]).toContain("FOR UPDATE");
    expect(queryRawSql.join("\n")).not.toContain('WITH "candidates"');
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(aggregate).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        blockedAt: new Date("2026-04-20T12:00:00.000Z"),
      }),
    }));
    const updateData = (update.mock.calls[0]?.[0] as { data?: Record<string, unknown> } | undefined)
      ?.data;
    expect(updateData).not.toHaveProperty("lastUsageAt");
    expect(updateData).not.toHaveProperty("spentUsdMicros");
  });

  it("clears stale block metadata without rewriting usage totals", async () => {
    const aggregate = vi.fn(async () => ({
      _max: {
        occurredAt: new Date("2026-04-20T12:00:00.000Z"),
      },
      _sum: {
        allowanceCostUsdMicros: 177_000_000n,
      },
    }));
    const update = vi.fn(async (args?: unknown) => {
      void args;
      return undefined;
    });
    const prisma = createGatePrisma({
      aggregate,
      billingPlanCode: "launch_edge_monthly",
      findUniquePeriod: {
        billingPlanCode: "launch_edge_monthly",
        blockedAt: new Date("2026-04-20T12:00:00.000Z"),
        limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
        periodEnd: new Date("2026-05-15T00:00:00.000Z"),
        periodStart: new Date("2026-04-15T00:00:00.000Z"),
        spentUsdMicros: 0n,
      },
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      periodEnd: new Date("2026-05-15T00:00:00.000Z"),
      periodStart: new Date("2026-04-15T00:00:00.000Z"),
      spentUsdMicros: 0n,
      update,
    });

    await expect(resolveHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T12:05:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });

    expect(aggregate).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        blockedAt: null,
      }),
    }));
    const updateData = (update.mock.calls[0]?.[0] as { data?: Record<string, unknown> } | undefined)
      ?.data;
    expect(updateData).not.toHaveProperty("lastUsageAt");
    expect(updateData).not.toHaveProperty("spentUsdMicros");
  });
});

describe("readHostedAiUsageGate", () => {
  it("reads an allowed projected member without opening a transaction or rereading admission", async () => {
    const database = createGatePrisma({ spentUsdMicros: 0n });
    const memberState = await database.hostedMember.findUnique();
    database.hostedMember.findUnique.mockClear();
    const transaction = vi.fn(async () => { throw new Error("unexpected transaction"); });
    const prisma = { ...database, $transaction: transaction };

    await expect(checkHostedAiUsageGate({
      memberId: "member_123",
      memberState,
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({ allowed: true });
    expect(transaction).not.toHaveBeenCalled();
    expect(database.hostedMember.findUnique).not.toHaveBeenCalled();
    expect(database.hostedAiUsagePeriod.findUnique).toHaveBeenCalledTimes(1);
    expect(database.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(database.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(database.$queryRaw).not.toHaveBeenCalled();
    expect(database.$executeRaw).not.toHaveBeenCalled();
  });

  it("opens only the authoritative transaction when a projected denial needs confirmation", async () => {
    const oldDatabase = createGatePrisma({ spentUsdMicros: 0n, suspendedAt: new Date() });
    const memberState = await oldDatabase.hostedMember.findUnique();
    const database = createGatePrisma({ spentUsdMicros: 0n });
    const transaction = vi.fn(async (run: (tx: typeof database) => Promise<unknown>) => run(database));
    const prisma = { ...database, $transaction: transaction };

    await expect(checkHostedAiUsageGate({
      memberId: "member_123",
      memberState,
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({ allowed: true });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(database.hostedMember.findUnique).toHaveBeenCalledTimes(1);
    expect(database.$queryRaw).toHaveBeenCalled();
  });

  it("confirms a projected denial with freshly read billing state", async () => {
    const oldPrisma = createGatePrisma({ spentUsdMicros: 0n, suspendedAt: new Date() });
    const memberState = await oldPrisma.hostedMember.findUnique();
    const prisma = createGatePrisma({ spentUsdMicros: 0n });

    await expect(checkHostedAiUsageGate({
      memberId: "member_123",
      memberState,
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({ allowed: true });
    expect(prisma.hostedMember.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalled();
  });

  it("shows zero spend immediately when Pulse upgrades to Edge", async () => {
    const prisma = createGatePrisma({
      billingPlanCode: "launch_edge_monthly",
      billingRefUpdatedAt: new Date("2026-03-29T11:59:00.000Z"),
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        blockedAt: new Date("2026-03-28T12:00:00.000Z"),
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        periodEnd: new Date("2026-04-01T00:00:00.000Z"),
        periodStart: new Date("2026-03-01T00:00:00.000Z"),
        spentUsdMicros: 6_000_000n,
      },
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      spentUsdMicros: 6_000_000n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("shows zero spend immediately when a Pulse Trial converts to paid Pulse", async () => {
    const periodStart = new Date("2026-04-01T12:00:00.000Z");
    const paidPeriodEnd = new Date("2026-05-01T12:00:00.000Z");
    const prisma = createGatePrisma({
      billingPhase: "paid",
      billingRefUpdatedAt: new Date("2026-04-08T11:59:59.000Z"),
      checkoutOffer: "pulse_trial_7d",
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        blockedAt: new Date("2026-04-07T12:00:00.000Z"),
        limitUsdMicros: 4_500_000n,
        periodEnd: new Date("2026-04-08T12:00:00.000Z"),
        periodStart,
        spentUsdMicros: 4_000_000n,
      },
      periodEnd: paidPeriodEnd,
      periodStart,
      pulseTrialPolicyVersion: "pulse-trial-2026-06-30-v2",
      pulseTrialRedeemedAt: periodStart,
      spentUsdMicros: 4_000_000n,
      trialEndsAt: new Date("2026-04-08T12:00:00.000Z"),
      trialStartedAt: periodStart,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-08T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_monthly",
      limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      periodEnd: paidPeriodEnd,
      remainingUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("honors manual usage-period counter resets on the read-first gate", async () => {
    const aggregate = vi.fn(async () => ({
      _max: {
        occurredAt: new Date("2026-04-20T12:00:00.000Z"),
      },
      _sum: {
        allowanceCostUsdMicros: 177_000_000n,
      },
    }));
    const prisma = createGatePrisma({
      aggregate,
      billingPlanCode: "launch_edge_monthly",
      findUniquePeriod: {
        billingPlanCode: "launch_edge_monthly",
        blockedAt: new Date("2026-04-20T12:00:00.000Z"),
        limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
        periodEnd: new Date("2026-05-15T00:00:00.000Z"),
        periodStart: new Date("2026-04-15T00:00:00.000Z"),
        spentUsdMicros: 0n,
      },
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      periodEnd: new Date("2026-05-15T00:00:00.000Z"),
      periodStart: new Date("2026-04-15T00:00:00.000Z"),
      spentUsdMicros: 0n,
    });

    await expect(checkHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T12:05:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      remainingUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(aggregate).not.toHaveBeenCalled();
    expect(prisma.hostedMember.findUnique).toHaveBeenCalledTimes(1);
  });

  it("reads Family-sponsored allowance instead of stale direct trial state without writes", async () => {
    const prisma = createGatePrisma({
      billingPhase: "trial",
      checkoutOffer: "pulse_trial_7d",
      familyAccessActive: true,
      findUniquePeriod: null,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      pulseTrialPolicyVersion: "pulse-trial-2026-05-05-v1",
      spentUsdMicros: 0n,
      trialEndsAt: new Date("2026-04-08T12:00:00.000Z"),
      trialStartedAt: new Date("2026-04-01T12:00:00.000Z"),
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-09T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_monthly",
      limitUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      remainingUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.hostedAccountGroupMembership.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.hostedAccountGroupBillingRef.findUnique).not.toHaveBeenCalled();
  });

  it("keeps direct paid billing periods for Family-sponsored members", async () => {
    const prisma = createGatePrisma({
      billingPhase: "paid",
      billingPlanCode: "launch_edge_monthly",
      familyAccessActive: true,
      findUniquePeriod: null,
      periodEnd: new Date("2026-05-08T12:00:00.000Z"),
      periodStart: new Date("2026-04-08T12:00:00.000Z"),
      spentUsdMicros: 3_000_000n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      periodEnd: new Date("2026-05-08T12:00:00.000Z"),
      periodStart: new Date("2026-04-08T12:00:00.000Z"),
      remainingUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("uses Family-sponsored allowance when stale direct paid phase is not active", async () => {
    const prisma = createGatePrisma({
      billingPhase: "paid",
      billingPlanCode: "launch_edge_monthly",
      billingStatus: HostedBillingStatus.canceled,
      familyAccessActive: true,
      findUniquePeriod: null,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      spentUsdMicros: 0n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      billingPlanCode: "launch_monthly",
      limitUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      periodEnd: new Date("2026-05-01T00:00:00.000Z"),
      periodStart: new Date("2026-04-01T00:00:00.000Z"),
      remainingUsdMicros: FAMILY_PULSE_ALLOWANCE_USD_MICROS,
      spentUsdMicros: 0n,
    });
  });

  it("reads a direct legacy fixed Pulse limit through its current paid period", async () => {
    const prisma = createGatePrisma({
      billingPhase: "paid",
      billingPlanCode: "launch_monthly",
      limitUsdMicros: 10_000_000n,
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      spentUsdMicros: 8_000_000n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      allowanceSource: "direct_paid_member_plan",
      billingPlanCode: "launch_monthly",
      limitUsdMicros: 10_000_000n,
      remainingUsdMicros: 2_000_000n,
      spentUsdMicros: 8_000_000n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
  });

  it("reads a Family-sponsored legacy fixed Edge limit through its current paid period", async () => {
    const prisma = createGatePrisma({
      billingPlanCode: "launch_edge_monthly",
      billingStatus: HostedBillingStatus.not_started,
      familyAccessActive: true,
      familyPlanCode: "edge",
      limitUsdMicros: 25_000_000n,
      periodEnd: new Date("2026-04-01T00:00:00.000Z"),
      periodStart: new Date("2026-03-01T00:00:00.000Z"),
      spentUsdMicros: 17_000_000n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      allowanceSource: "family_sponsored_plan",
      billingPlanCode: "launch_edge_monthly",
      limitUsdMicros: 25_000_000n,
      remainingUsdMicros: 8_000_000n,
      spentUsdMicros: 17_000_000n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
  });

  it("reads gate state without creating or updating usage-period rows", async () => {
    const aggregate = vi.fn(async () => ({
      _max: {
        occurredAt: new Date("2026-03-29T12:00:00.000Z"),
      },
      _sum: {
        allowanceCostUsdMicros: 11_000_000n,
      },
    }));
    const prisma = createGatePrisma({
      aggregate,
      findUniquePeriod: null,
      spentUsdMicros: 0n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      spentUsdMicros: 0n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(aggregate).not.toHaveBeenCalled();
  });

  it("uses a thread-container monthly cap instead of the normal member allowance", async () => {
    const prisma = createGatePrisma({
      spentUsdMicros: 1_000_000n,
      threadContainerLimitUsdMicros: 4_500_000n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      limitUsdMicros: 4_500_000n,
      remainingUsdMicros: 3_500_000n,
      spentUsdMicros: 1_000_000n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
  });

  it("blocks exhausted thread-container usage with a neutral notice", async () => {
    const prisma = createGatePrisma({
      spentUsdMicros: 4_500_000n,
      threadContainerLimitUsdMicros: 4_500_000n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      allowanceSource: "thread_container",
      reason: "ai_usage_limit_exceeded",
      userNotice: {
        code: "thread_usage_limit_reached",
        message: expect.not.stringContaining("https://"),
      },
    });
  });

  it("allows a not_started container member through its active owner", async () => {
    // Containers are created not_started; their own billing must never be an
    // early denial — the container branch decides via the owner.
    const prisma = createGatePrisma({
      billingStatus: HostedBillingStatus.not_started,
      spentUsdMicros: 1_000_000n,
      threadContainerLimitUsdMicros: 4_500_000n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      limitUsdMicros: 4_500_000n,
      remainingUsdMicros: 3_500_000n,
    });
  });

  it("allows a not_started container member through a family-sponsored owner", async () => {
    const prisma = createGatePrisma({
      billingStatus: HostedBillingStatus.not_started,
      spentUsdMicros: 0n,
      threadContainerLimitUsdMicros: 4_500_000n,
      threadContainerOwnerFamilySponsored: true,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      limitUsdMicros: 4_500_000n,
    });
  });

  it("denies a suspended container member even with an active owner", async () => {
    const prisma = createGatePrisma({
      billingStatus: HostedBillingStatus.not_started,
      spentUsdMicros: 0n,
      suspendedAt: new Date("2026-03-20T00:00:00.000Z"),
      threadContainerLimitUsdMicros: 4_500_000n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      reason: "hosted_access_inactive",
    });
  });

  it("denies thread-container usage when the owner authority is inactive", async () => {
    const prisma = createGatePrisma({
      billingStatus: HostedBillingStatus.not_started,
      spentUsdMicros: 1_000_000n,
      threadContainerLimitUsdMicros: 4_500_000n,
      threadContainerOwnerBillingStatus: HostedBillingStatus.paused,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      limitUsdMicros: 4_500_000n,
      reason: "hosted_access_inactive",
      remainingUsdMicros: 0n,
      spentUsdMicros: 0n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
  });

  it("allows thread-container usage when an active participant has access", async () => {
    const prisma = createGatePrisma({
      billingStatus: HostedBillingStatus.not_started,
      spentUsdMicros: 1_000_000n,
      threadContainerLimitUsdMicros: 4_500_000n,
      threadContainerOwnerBillingStatus: HostedBillingStatus.paused,
      threadContainerParticipantActive: true,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      limitUsdMicros: 4_500_000n,
      remainingUsdMicros: 3_500_000n,
      spentUsdMicros: 1_000_000n,
    });

    expect(prisma.hostedThreadContainerParticipant.findFirst).toHaveBeenCalledWith({
      select: {
        participantMemberId: true,
      },
      where: expect.objectContaining({
        containerMemberId: "member_123",
        lastSeenAt: { gte: new Date("2026-03-22T12:00:00.000Z") },
        removedAt: null,
      }),
    });
  });

  it("uses usage-period spend for billing periods before allowing", async () => {
    const aggregate = vi.fn(async () => ({
      _max: {
        occurredAt: new Date("2026-04-20T12:00:00.000Z"),
      },
      _sum: {
        allowanceCostUsdMicros: 11_000_000n,
      },
    }));
    const prisma = createGatePrisma({
      aggregate,
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        periodEnd: new Date("2026-05-15T00:00:00.000Z"),
        periodStart: new Date("2026-04-15T00:00:00.000Z"),
        spentUsdMicros: 5_000_000n,
      },
      periodEnd: new Date("2026-05-15T00:00:00.000Z"),
      periodStart: new Date("2026-04-15T00:00:00.000Z"),
      spentUsdMicros: 5_000_000n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      spentUsdMicros: 5_000_000n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(aggregate).not.toHaveBeenCalled();
  });

  it("uses non-expiring starter credit without aggregating historical usage rows", async () => {
    const aggregate = vi.fn(async () => ({
      _max: { occurredAt: null },
      _sum: { allowanceCostUsdMicros: 0n },
    }));
    const periodStart = new Date(0);
    const periodEnd = new Date("2099-12-31T23:59:59.999Z");
    const prisma = createGatePrisma({
      aggregate,
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        limitUsdMicros: 0n,
        periodEnd,
        periodStart,
        spentUsdMicros: 0n,
      },
      limitUsdMicros: 0n,
      periodEnd,
      periodStart,
      spentUsdMicros: 0n,
      stripeSubscriptionLookupKey: null,
      usageCreditBalanceUsdMicros: 2_800_000n,
      usageCreditLedgerVersion: 2n,
    });

    await expect(readHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-04-20T13:05:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      allowanceSource: "direct_starter",
      remainingUsdMicros: 2_800_000n,
      spentUsdMicros: 0n,
      usageCreditBalanceUsdMicros: 2_800_000n,
    });

    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(aggregate).not.toHaveBeenCalled();
  });

});

describe("readHostedAiUsageGateSnapshots", () => {
  it("uses the canonical gate decision and attaches exact persisted metadata", async () => {
    const now = new Date("2026-07-22T18:00:00.000Z");
    const periodStart = new Date("2026-07-05T00:00:00.000Z");
    const periodEnd = new Date("2026-08-05T00:00:00.000Z");
    const periodUpdatedAt = new Date("2026-07-22T17:00:00.000Z");
    const prisma = createGatePrisma({
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        blockedAt: new Date("2026-07-22T16:55:00.000Z"),
        limitUsdMicros: 10_000_000n,
        periodEnd,
        periodStart,
        spentUsdMicros: 10_000_000n,
        updatedAt: periodUpdatedAt,
      },
      periodEnd,
      periodStart,
      spentUsdMicros: 10_000_000n,
    });
    const transaction = vi.fn(async (
      run: (tx: typeof prisma) => Promise<unknown>,
      options?: { isolationLevel?: string },
    ) => {
      void options;
      return run(prisma);
    });

    const snapshots = await readHostedAiUsageGateSnapshots({
      memberIds: ["member_123"],
      now,
      prisma: { $transaction: transaction } as never,
    });

    expect(snapshots.get("member_123")).toMatchObject({
      decision: {
        allowed: false,
        allowanceSource: "direct_paid_member_plan",
        periodEnd,
        periodStart,
        reason: "ai_usage_limit_exceeded",
        spentUsdMicros: 10_000_000n,
      },
      periodPersistedAt: periodUpdatedAt,
    });
    expect(prisma.hostedAiUsagePeriod.findUnique).toHaveBeenCalledWith({
      select: { updatedAt: true },
      where: {
        memberId_periodStart: {
          memberId: "member_123",
          periodStart,
        },
      },
    });
    expect(transaction).toHaveBeenCalledWith(
      expect.any(Function),
      { isolationLevel: "RepeatableRead" },
    );
  });

  it("derives admission from the current plan instead of stale block metadata", async () => {
    const now = new Date("2026-07-22T18:00:00.000Z");
    const periodStart = new Date("2026-07-05T00:00:00.000Z");
    const periodEnd = new Date("2026-08-05T00:00:00.000Z");
    const periodUpdatedAt = new Date("2026-07-22T17:00:00.000Z");

    const increasedPlan = createGatePrisma({
      billingPlanCode: "launch_edge_monthly",
      billingRefUpdatedAt: new Date("2026-07-22T16:54:00.000Z"),
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        blockedAt: new Date("2026-07-22T16:55:00.000Z"),
        limitUsdMicros: 10_000_000n,
        periodEnd,
        periodStart,
        spentUsdMicros: 10_000_000n,
        updatedAt: periodUpdatedAt,
      },
      periodEnd,
      periodStart,
      spentUsdMicros: 10_000_000n,
    });
    const increasedTransaction = vi.fn(async (
      run: (tx: typeof increasedPlan) => Promise<unknown>,
      options?: { isolationLevel?: string },
    ) => {
      void options;
      return run(increasedPlan);
    });

    const increasedSnapshots = await readHostedAiUsageGateSnapshots({
      memberIds: ["member_123"],
      now,
      prisma: { $transaction: increasedTransaction } as never,
    });

    expect(increasedSnapshots.get("member_123")).toMatchObject({
      decision: {
        allowed: true,
        limitUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
        remainingUsdMicros: DIRECT_EDGE_ALLOWANCE_USD_MICROS,
        spentUsdMicros: 0n,
      },
      periodPersistedAt: periodUpdatedAt,
    });

    const decreasedPlan = createGatePrisma({
      billingPlanCode: "launch_monthly",
      findUniquePeriod: {
        billingPlanCode: "launch_edge_monthly",
        blockedAt: null,
        limitUsdMicros: 25_000_000n,
        periodEnd,
        periodStart,
        spentUsdMicros: 11_000_000n,
        updatedAt: periodUpdatedAt,
      },
      periodEnd,
      periodStart,
      spentUsdMicros: 11_000_000n,
    });
    const decreasedTransaction = vi.fn(async (
      run: (tx: typeof decreasedPlan) => Promise<unknown>,
      options?: { isolationLevel?: string },
    ) => {
      void options;
      return run(decreasedPlan);
    });

    const decreasedSnapshots = await readHostedAiUsageGateSnapshots({
      memberIds: ["member_123"],
      now,
      prisma: { $transaction: decreasedTransaction } as never,
    });

    expect(decreasedSnapshots.get("member_123")).toMatchObject({
      decision: {
        allowed: false,
        limitUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        reason: "ai_usage_limit_exceeded",
        remainingUsdMicros: 0n,
      },
      periodPersistedAt: periodUpdatedAt,
    });
  });

  it("uses one sequential short transaction per admitted dashboard member", async () => {
    const now = new Date("2026-07-22T18:00:00.000Z");
    const periodStart = new Date("2026-07-05T00:00:00.000Z");
    const periodEnd = new Date("2026-08-05T00:00:00.000Z");
    const periodUpdatedAt = new Date("2026-07-22T17:00:00.000Z");
    const memberIds = Array.from(
      { length: 25 },
      (_, index) => `member_${String(index + 1).padStart(2, "0")}`,
    );
    const prisma = createGatePrisma({
      findUniquePeriod: {
        billingPlanCode: "launch_monthly",
        blockedAt: null,
        limitUsdMicros: 10_000_000n,
        periodEnd,
        periodStart,
        spentUsdMicros: 1_000_000n,
        updatedAt: periodUpdatedAt,
      },
      periodEnd,
      periodStart,
      spentUsdMicros: 1_000_000n,
    });
    let activeTransactions = 0;
    let maximumActiveTransactions = 0;
    const transaction = vi.fn(async (
      run: (tx: typeof prisma) => Promise<unknown>,
      options?: { isolationLevel?: string },
    ) => {
      expect(options).toEqual({ isolationLevel: "RepeatableRead" });
      activeTransactions += 1;
      maximumActiveTransactions = Math.max(
        maximumActiveTransactions,
        activeTransactions,
      );
      try {
        return await run(prisma);
      } finally {
        activeTransactions -= 1;
      }
    });

    const snapshots = await readHostedAiUsageGateSnapshots({
      memberIds,
      now,
      prisma: { $transaction: transaction } as never,
    });

    expect([...snapshots.keys()]).toEqual(memberIds);
    expect(transaction).toHaveBeenCalledTimes(memberIds.length);
    expect(maximumActiveTransactions).toBe(1);
    expect(prisma.hostedMember.findUnique).toHaveBeenCalledTimes(
      memberIds.length,
    );
    expect(prisma.hostedAiUsagePeriod.findUnique).toHaveBeenCalledTimes(
      memberIds.length * 2,
    );
    for (const memberId of memberIds) {
      expect(prisma.hostedAiUsagePeriod.findUnique).toHaveBeenCalledWith({
        select: { updatedAt: true },
        where: {
          memberId_periodStart: { memberId, periodStart },
        },
      });
    }
    expect(prisma.hostedAiUsagePeriod).not.toHaveProperty("findMany");
  });
});

describe("checkHostedAiUsageGate", () => {
  it("serves allow decisions from the read gate without usage-period writes", async () => {
    const prisma = createGatePrisma({
      spentUsdMicros: 5_400_000n,
    });

    await expect(checkHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: true,
      remainingUsdMicros: 1_000_000n,
      spentUsdMicros: 5_400_000n,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).not.toHaveBeenCalled();
    expect(prisma.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("confirms exhausted read decisions through the mutating gate", async () => {
    const prisma = createGatePrisma({
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
    });
    prisma.hostedMember.findUnique = vi.fn(async () => ({
      billingRef: {
        currentBillingPhase: null,
        currentBillingPlanCode: "launch_monthly",
        currentCheckoutOffer: null,
        currentPeriodEnd: new Date("2026-04-01T00:00:00.000Z"),
        currentPeriodStart: new Date("2026-03-01T00:00:00.000Z"),
        stripeSubscriptionLookupKey: null,
        currentTrialEndsAt: null,
        currentTrialStartedAt: null,
        pulseTrialPolicyVersion: null,
        pulseTrialRedeemedAt: null,
        scheduledBillingEffectiveAt: null,
        scheduledBillingPlanCode: null,
        usagePlanTransitionAt: null,
        usagePlanTransitionFromCode: null,
        usagePlanTransitionKind: null,
        usagePlanTransitionToCode: null,
        updatedAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      billingStatus: HostedBillingStatus.active,
      id: "member_123",
      suspendedAt: null,
      threadContainer: null,
      usageCreditBalanceUsdMicros: 0n,
      usageCreditLedgerVersion: 0n,
    }));

    await expect(checkHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      reason: "ai_usage_limit_exceeded",
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
    });

    expect(prisma.hostedMember.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.hostedAiUsagePeriod.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.hostedAiUsagePeriod.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          blockedAt: new Date("2026-03-29T12:00:00.000Z"),
        }),
      }),
    );
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("records blocked metadata when the mutating gate confirms exhaustion", async () => {
    const prisma = createGatePrisma({
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
    });
    const update = prisma.hostedAiUsagePeriod.update;
    prisma.hostedMember.findUnique = vi.fn(async () => ({
      billingRef: {
        currentBillingPhase: null,
        currentBillingPlanCode: "launch_monthly",
        currentCheckoutOffer: null,
        currentPeriodEnd: new Date("2026-04-01T00:00:00.000Z"),
        currentPeriodStart: new Date("2026-03-01T00:00:00.000Z"),
        stripeSubscriptionLookupKey: null,
        currentTrialEndsAt: null,
        currentTrialStartedAt: null,
        pulseTrialPolicyVersion: null,
        pulseTrialRedeemedAt: null,
        scheduledBillingEffectiveAt: null,
        scheduledBillingPlanCode: null,
        usagePlanTransitionAt: null,
        usagePlanTransitionFromCode: null,
        usagePlanTransitionKind: null,
        usagePlanTransitionToCode: null,
        updatedAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      billingStatus: HostedBillingStatus.active,
      id: "member_123",
      suspendedAt: null,
      threadContainer: null,
      usageCreditBalanceUsdMicros: 0n,
      usageCreditLedgerVersion: 0n,
    }));
    await expect(checkHostedAiUsageGate({
      memberId: "member_123",
      now: "2026-03-29T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      allowed: false,
      reason: "ai_usage_limit_exceeded",
      spentUsdMicros: DIRECT_PULSE_ALLOWANCE_USD_MICROS,
    });

    expect(prisma.hostedAiUsagePeriod.createMany).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        blockedAt: new Date("2026-03-29T12:00:00.000Z"),
      }),
    }));
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });
});

function createAllowanceTx(input: {
  billingPhase?: string | null;
  billingPlanCode?: string;
  billingRefBookkeepingUpdatedAt?: Date;
  billingRefUpdatedAt?: Date;
  blockedAt?: Date | null;
  checkoutOffer?: string | null;
  executeRaw: AllowanceExecuteRawMock;
  familyAccessActive?: boolean;
  familyBillingPlanCode?: string | null;
  familyPlanCode?: "edge" | "max" | "pulse";
  familyPeriodEnd?: Date | null;
  familyPeriodStart?: Date | null;
  familyUpdatedAt?: Date;
  highestBillingPlanCode?: string | null;
  hostedAiUsageAggregate?: ReturnType<typeof vi.fn>;
  hostedAiUsageUpdateMany: ReturnType<typeof vi.fn>;
  limitUsdMicros?: bigint;
  periodEnd?: Date;
  periodStart?: Date;
  planResetAt?: Date | null;
  pulseTrialPolicyVersion?: string | null;
  pulseTrialRedeemedAt?: Date | null;
  spentUsdMicros?: bigint;
  stripeSubscriptionLookupKey?: string | null;
  threadContainerLimitUsdMicros?: bigint | null;
  trialEndsAt?: Date | null;
  trialStartedAt?: Date | null;
  usageCreditBalanceUsdMicros?: bigint;
  usageCreditLedgerVersion?: bigint;
}) {
  const familyPeriodStart = input.familyPeriodStart === undefined
    ? input.periodStart ?? new Date("2026-03-01T00:00:00.000Z")
    : input.familyPeriodStart;
  const familyPeriodEnd = input.familyPeriodEnd === undefined
    ? input.periodEnd ?? new Date("2026-04-01T00:00:00.000Z")
    : input.familyPeriodEnd;
  const defaultAggregate = vi.fn()
    .mockResolvedValueOnce({
      _max: {
        occurredAt: null,
      },
      _sum: {
        allowanceCostUsdMicros: null,
      },
    })
    .mockResolvedValue({
      _max: {
        occurredAt: new Date("2026-03-29T12:00:00.000Z"),
      },
      _sum: {
        allowanceCostUsdMicros: 1337n,
      },
    });

  return {
    $executeRaw: input.executeRaw,
    $queryRaw: vi.fn<AllowanceQueryRaw>(async (sql) =>
      sql.join("?").includes('FROM "hosted_ai_usage_period"')
        ? [{
            billingPlanCode: input.billingPlanCode ?? "launch_monthly",
            blockedAt: input.blockedAt ?? null,
            highestBillingPlanCode:
              input.highestBillingPlanCode === undefined
                ? input.billingPlanCode ?? "launch_monthly"
                : input.highestBillingPlanCode,
            lastUsageAt: null,
            limitUsdMicros: input.limitUsdMicros ?? DIRECT_PULSE_ALLOWANCE_USD_MICROS,
            periodEnd: input.periodEnd ?? new Date("2026-04-01T00:00:00.000Z"),
            periodStart: input.periodStart ?? new Date("2026-03-01T00:00:00.000Z"),
            planResetAt: input.planResetAt ?? null,
            spentUsdMicros: input.spentUsdMicros ?? 0n,
        }]
        : []
    ),
    hostedAiUsage: {
      aggregate: input.hostedAiUsageAggregate ?? defaultAggregate,
      updateMany: input.hostedAiUsageUpdateMany,
    },
    hostedAiUsagePeriod: {
      createMany: vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async (args?: {
        data?: {
          billingPlanCode?: string;
          blockedAt?: Date | null;
          highestBillingPlanCode?: string;
          limitUsdMicros?: bigint;
          periodEnd?: Date;
          planResetAt?: Date;
          spentUsdMicros?: bigint;
        };
      }) => ({
        billingPlanCode: args?.data?.billingPlanCode ?? input.billingPlanCode ?? "launch_monthly",
        blockedAt: args?.data?.blockedAt ?? input.blockedAt ?? null,
        highestBillingPlanCode:
          args?.data?.highestBillingPlanCode
          ?? input.highestBillingPlanCode
          ?? input.billingPlanCode
          ?? "launch_monthly",
        limitUsdMicros:
          args?.data?.limitUsdMicros
          ?? input.limitUsdMicros
          ?? DIRECT_PULSE_ALLOWANCE_USD_MICROS,
        periodEnd: args?.data?.periodEnd ?? input.periodEnd ?? new Date("2026-04-01T00:00:00.000Z"),
        periodStart: input.periodStart ?? new Date("2026-03-01T00:00:00.000Z"),
        planResetAt: args?.data?.planResetAt ?? input.planResetAt ?? null,
        spentUsdMicros: args?.data?.spentUsdMicros ?? input.spentUsdMicros ?? 0n,
      })),
    },
    hostedAccountGroupMembership: {
      count: vi.fn(async () => input.familyAccessActive ? 2 : 0),
      findFirst: vi.fn(async () => input.familyAccessActive
        ? {
            group: {
              billingRef: {
                currentBillingPlanCode: input.familyBillingPlanCode ?? "launch_family_monthly",
                currentBillingPhase: "paid",
                currentPeriodEnd: familyPeriodEnd,
                currentPeriodStart: familyPeriodStart,
              },
              billingStatus: HostedBillingStatus.active,
              id: "hbag_family",
              ownerMemberId: "member_owner",
              suspendedAt: null,
            },
            groupId: "hbag_family",
            memberId: "member_123",
            planCode: input.familyPlanCode ?? "pulse",
            role: "member",
            status: "active",
            usagePlanTransitionAt: input.familyUpdatedAt ?? null,
            usagePlanTransitionFromCode: input.familyUpdatedAt
              ? "launch_monthly"
              : null,
            usagePlanTransitionKind: input.familyUpdatedAt
              ? "plan_upgrade"
              : null,
            usagePlanTransitionToCode: input.familyUpdatedAt
              ? "launch_edge_monthly"
              : null,
            updatedAt: input.familyUpdatedAt ?? new Date("2026-03-01T00:00:00.000Z"),
          }
        : null),
    },
    hostedAccountGroupInvite: {
      count: vi.fn(async () => 0),
    },
    hostedAccountGroupBillingRef: {
      findUnique: vi.fn(async () => input.familyAccessActive
        ? {
            currentBillingPlanCode: input.familyBillingPlanCode ?? "launch_family_monthly",
            currentBillingPhase: "paid",
            currentPeriodEnd: familyPeriodEnd,
            currentPeriodStart: familyPeriodStart,
          }
        : null),
    },
    hostedMember: {
      findUnique: vi.fn(async () => ({
        billingRef: {
          currentBillingPhase: input.billingPhase ?? null,
          currentBillingPlanCode: input.billingPlanCode ?? "launch_monthly",
          currentCheckoutOffer: input.checkoutOffer ?? null,
          currentPeriodEnd: input.periodEnd ?? new Date("2026-04-01T00:00:00.000Z"),
          currentPeriodStart: input.periodStart ?? new Date("2026-03-01T00:00:00.000Z"),
          stripeSubscriptionLookupKey:
            input.stripeSubscriptionLookupKey === undefined
              ? "subscription-lookup"
              : input.stripeSubscriptionLookupKey,
          currentTrialEndsAt: input.trialEndsAt ?? null,
          currentTrialStartedAt: input.trialStartedAt ?? null,
          pulseTrialPolicyVersion: input.pulseTrialPolicyVersion ?? null,
          pulseTrialRedeemedAt: input.pulseTrialRedeemedAt ?? null,
          usagePlanTransitionAt: input.billingRefUpdatedAt ?? null,
          usagePlanTransitionFromCode: input.billingRefUpdatedAt
            ? "launch_monthly"
            : null,
          usagePlanTransitionKind: input.billingRefUpdatedAt
            ? input.billingPhase === "paid" && input.trialStartedAt
              ? "trial_conversion"
              : "plan_upgrade"
            : null,
          usagePlanTransitionToCode: input.billingRefUpdatedAt
            ? input.billingPlanCode ?? "launch_monthly"
            : null,
          updatedAt:
            input.billingRefBookkeepingUpdatedAt
            ?? input.billingRefUpdatedAt
            ?? new Date("2026-03-01T00:00:00.000Z"),
        },
        billingStatus: HostedBillingStatus.active,
        id: "member_123",
        suspendedAt: null,
        threadContainer: input.threadContainerLimitUsdMicros == null
          ? null
          : {
              monthlyUsageLimitUsdMicros: input.threadContainerLimitUsdMicros,
              owner: {
                accountGroupMemberships: [],
                billingStatus: HostedBillingStatus.active,
                suspendedAt: null,
              },
            },
        usageCreditBalanceUsdMicros: input.usageCreditBalanceUsdMicros ?? 0n,
        usageCreditLedgerVersion: input.usageCreditLedgerVersion ?? 0n,
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        usageCreditLedgerVersion: input.usageCreditLedgerVersion ?? 0n,
      })),
    },
  };
}

describe("image access through the canonical usage gate", () => {
  it.each([
    { funding: "house allowance only", sponsored: false, purchased: false, ownerPaid: false, credit: 0n, allowed: false },
    { funding: "ops credit only", sponsored: false, purchased: false, ownerPaid: false, credit: 5_000_000n, allowed: false },
    { funding: "active sponsorship", sponsored: true, purchased: false, ownerPaid: false, credit: 0n, allowed: true },
    { funding: "remaining paid credit", sponsored: false, purchased: true, ownerPaid: false, credit: 5_000_000n, allowed: true },
    { funding: "a paid owner", sponsored: false, purchased: false, ownerPaid: true, credit: 0n, allowed: true },
  ])("checks group image funding with $funding", async ({ sponsored, purchased, ownerPaid, credit, allowed }) => {
    const prisma = {
      ...createGatePrisma({
        threadContainerLimitUsdMicros: 4_500_000n,
        stripeSubscriptionLookupKey: null,
        spentUsdMicros: 0n,
        usageCreditBalanceUsdMicros: credit,
      }),
      hostedGroupSponsorshipAuthorization: {
        findFirst: vi.fn(async () => sponsored ? { id: "sponsorship_synthetic" } : null),
      },
      hostedThreadContainer: {
        findUnique: vi.fn(async () => ({
          owner: {
            id: "member_owner",
            billingStatus: ownerPaid ? HostedBillingStatus.active : HostedBillingStatus.not_started,
            suspendedAt: null,
            billingRef: ownerPaid
              ? { currentBillingPhase: "paid", currentCheckoutOffer: null, stripeSubscriptionLookupKey: null }
              : null,
          },
        })),
      },
      hostedUsageCreditPurchase: {
        findFirst: vi.fn(async () => purchased ? { id: "purchase_synthetic" } : null),
      },
    };
    await expect(readHostedAiUsageGate({ memberId: "member_123", prisma: prisma as never }))
      .resolves.toMatchObject({ allowed: true, allowanceSource: "thread_container" });
    await expect(readHostedImageGenerationAccess({ memberId: "member_123", prisma: prisma as never }))
      .resolves.toEqual({ allowed, reason: allowed ? "allowed" : "subscription_required" });
  });

  it.each(["launch_monthly", "launch_group_monthly"])("allows an active %s subscription", async (billingPlanCode) => {
    const prisma = createGatePrisma({ billingPhase: "paid", billingPlanCode, spentUsdMicros: 0n });
    await expect(readHostedImageGenerationAccess({ memberId: "member_123", prisma: prisma as never }))
      .resolves.toEqual({ allowed: true, reason: "allowed" });
  });

  it("does not treat a saved billing customer as a subscription", async () => {
    const prisma = createGatePrisma({
      billingPhase: "trial", stripeSubscriptionLookupKey: null, spentUsdMicros: 0n,
      usageCreditBalanceUsdMicros: 4_500_000n, usageCreditLedgerVersion: 1n,
    });
    const member = await prisma.hostedMember.findUnique();
    prisma.hostedMember.findUnique.mockResolvedValue({
      ...member,
      billingRef: Object.assign({}, member.billingRef, { stripeCustomerLookupKey: "customer_synthetic" }),
    });
    await expect(readHostedAiUsageGate({ memberId: "member_123", prisma: prisma as never }))
      .resolves.toMatchObject({ allowed: true, allowanceSource: "direct_starter" });
    await expect(readHostedImageGenerationAccess({ memberId: "member_123", prisma: prisma as never }))
      .resolves.toEqual({ allowed: false, reason: "subscription_required" });
  });
});

function createGatePrisma(input: {
  aggregate?: ReturnType<typeof vi.fn>;
  billingPhase?: string | null;
  billingPlanCode?: string;
  billingRefBookkeepingUpdatedAt?: Date;
  billingRefUpdatedAt?: Date;
  billingStatus?: HostedBillingStatus;
  checkoutOffer?: string | null;
  executeRaw?: ReturnType<typeof vi.fn>;
  familyAccessActive?: boolean;
  familyBillingPlanCode?: string | null;
  familyPlanCode?: "edge" | "max" | "pulse";
  familyPeriodEnd?: Date | null;
  familyPeriodStart?: Date | null;
  familyUpdatedAt?: Date;
  highestBillingPlanCode?: string | null;
  findUniquePeriod?: {
    billingPlanCode: string;
    blockedAt?: Date | null;
    highestBillingPlanCode?: string | null;
    lastUsageAt?: Date | null;
    limitUsdMicros: bigint;
    periodEnd: Date;
    periodStart: Date;
    planResetAt?: Date | null;
    spentUsdMicros: bigint;
    updatedAt?: Date;
  } | null;
  limitUsdMicros?: bigint;
  periodEnd?: Date;
  periodStart?: Date;
  planResetAt?: Date | null;
  pulseTrialPolicyVersion?: string | null;
  pulseTrialRedeemedAt?: Date | null;
  queryRaw?: ReturnType<typeof vi.fn>;
  scheduledBillingEffectiveAt?: Date | null;
  scheduledBillingPlanCode?: string | null;
  spentUsdMicros: bigint;
  stripeSubscriptionLookupKey?: string | null;
  threadContainerLimitUsdMicros?: bigint | null;
  threadContainerOwnerBillingStatus?: HostedBillingStatus;
  threadContainerOwnerFamilySponsored?: boolean;
  threadContainerOwnerSuspendedAt?: Date | null;
  threadContainerParticipantActive?: boolean;
  trialEndsAt?: Date | null;
  trialStartedAt?: Date | null;
  suspendedAt?: Date | null;
  update?: ReturnType<typeof vi.fn>;
  usageCreditBalanceUsdMicros?: bigint;
  usageCreditLedgerVersion?: bigint;
}) {
  const periodStart = input.periodStart ?? new Date("2026-03-01T00:00:00.000Z");
  const periodEnd = input.periodEnd ?? new Date("2026-04-01T00:00:00.000Z");
  const familyPeriodStart = input.familyPeriodStart === undefined
    ? periodStart
    : input.familyPeriodStart;
  const familyPeriodEnd = input.familyPeriodEnd === undefined
    ? periodEnd
    : input.familyPeriodEnd;
  const threadContainer = input.threadContainerLimitUsdMicros == null
    ? null
    : {
        monthlyUsageLimitUsdMicros: input.threadContainerLimitUsdMicros,
        owner: {
          accountGroupMemberships: input.threadContainerOwnerFamilySponsored
            ? [{
                group: {
                  billingStatus: HostedBillingStatus.active,
                  suspendedAt: null,
                },
                status: "active",
              }]
            : [],
          billingStatus: input.threadContainerOwnerFamilySponsored
            ? HostedBillingStatus.not_started
            : input.threadContainerOwnerBillingStatus ?? HostedBillingStatus.active,
          suspendedAt: input.threadContainerOwnerSuspendedAt ?? null,
        },
      };
  const defaultPeriod = {
    billingPlanCode: input.billingPlanCode ?? "launch_monthly",
    blockedAt: null,
    highestBillingPlanCode: input.highestBillingPlanCode === undefined
      ? input.findUniquePeriod?.billingPlanCode
        ?? input.billingPlanCode
        ?? "launch_monthly"
      : input.highestBillingPlanCode,
    lastUsageAt: input.spentUsdMicros > 0n
      ? new Date(periodStart.getTime() + 60_000)
      : null,
    limitUsdMicros: input.limitUsdMicros ?? DIRECT_PULSE_ALLOWANCE_USD_MICROS,
    periodEnd,
    periodStart,
    planResetAt: input.planResetAt ?? null,
    spentUsdMicros: input.spentUsdMicros,
    updatedAt: input.findUniquePeriod?.updatedAt ?? periodStart,
  };

  return {
    $executeRaw: input.executeRaw ?? vi.fn(async () => 1),
    $queryRaw: input.queryRaw ?? vi.fn<AllowanceQueryRaw>(async (sql) =>
      sql.join("?").includes('FROM "hosted_ai_usage_period"')
        ? [{ ...defaultPeriod, ...input.findUniquePeriod }]
        : []
    ),
    hostedAiUsage: {
      aggregate: input.aggregate ?? vi.fn(async () => ({
        _max: {
          occurredAt: input.spentUsdMicros > 0n
            ? new Date(periodStart.getTime() + 60_000)
            : null,
        },
        _sum: {
          allowanceCostUsdMicros: input.spentUsdMicros,
        },
      })),
    },
    hostedAiUsagePeriod: {
      createMany: vi.fn(async () => ({ count: 1 })),
      delete: vi.fn(async () => undefined),
      findUnique: vi.fn(async () =>
        input.findUniquePeriod === null
          ? null
          : input.findUniquePeriod === undefined
            ? defaultPeriod
            : { ...defaultPeriod, ...input.findUniquePeriod }
      ),
      update: input.update ?? vi.fn(async (args?: {
        data?: {
          billingPlanCode?: string;
          highestBillingPlanCode?: string;
          limitUsdMicros?: bigint;
          periodEnd?: Date;
          planResetAt?: Date;
          spentUsdMicros?: bigint;
        };
      }) => ({
        billingPlanCode: args?.data?.billingPlanCode ?? defaultPeriod.billingPlanCode,
        blockedAt: defaultPeriod.blockedAt,
        highestBillingPlanCode:
          args?.data?.highestBillingPlanCode ?? defaultPeriod.highestBillingPlanCode,
        limitUsdMicros: args?.data?.limitUsdMicros ?? defaultPeriod.limitUsdMicros,
        periodEnd: args?.data?.periodEnd ?? defaultPeriod.periodEnd,
        periodStart: defaultPeriod.periodStart,
        planResetAt: args?.data?.planResetAt ?? defaultPeriod.planResetAt,
        spentUsdMicros: args?.data?.spentUsdMicros ?? defaultPeriod.spentUsdMicros,
      })),
    },
    hostedAccountGroupMembership: {
      count: vi.fn(async () => input.familyAccessActive ? 2 : 0),
      findFirst: vi.fn(async () => input.familyAccessActive
        ? {
            group: {
              billingRef: {
                currentBillingPlanCode: input.familyBillingPlanCode ?? "launch_family_monthly",
                currentBillingPhase: "paid",
                currentPeriodEnd: familyPeriodEnd,
                currentPeriodStart: familyPeriodStart,
              },
              billingStatus: HostedBillingStatus.active,
              id: "hbag_family",
              ownerMemberId: "member_owner",
              suspendedAt: null,
            },
            groupId: "hbag_family",
            memberId: "member_123",
            planCode: input.familyPlanCode ?? "pulse",
            role: "member",
            status: "active",
            usagePlanTransitionAt: input.familyUpdatedAt ?? null,
            usagePlanTransitionFromCode: input.familyUpdatedAt
              ? "launch_monthly"
              : null,
            usagePlanTransitionKind: input.familyUpdatedAt
              ? "plan_upgrade"
              : null,
            usagePlanTransitionToCode: input.familyUpdatedAt
              ? "launch_edge_monthly"
              : null,
            updatedAt: input.familyUpdatedAt ?? periodStart,
          }
        : null),
    },
    hostedAccountGroupInvite: {
      count: vi.fn(async () => 0),
    },
    hostedAccountGroupBillingRef: {
      findUnique: vi.fn(async () => input.familyAccessActive
        ? {
            currentBillingPlanCode: input.familyBillingPlanCode ?? "launch_family_monthly",
            currentBillingPhase: "paid",
            currentPeriodEnd: familyPeriodEnd,
            currentPeriodStart: familyPeriodStart,
          }
        : null),
    },
    hostedMember: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({
        billingRef: {
          currentBillingPhase: input.billingPhase ?? null,
          currentBillingPlanCode: input.billingPlanCode ?? "launch_monthly",
          currentCheckoutOffer: input.checkoutOffer ?? null,
          currentPeriodEnd: periodEnd,
          currentPeriodStart: periodStart,
          stripeSubscriptionLookupKey:
            input.stripeSubscriptionLookupKey === undefined
              ? "subscription-lookup"
              : input.stripeSubscriptionLookupKey,
          currentTrialEndsAt: input.trialEndsAt ?? null,
          currentTrialStartedAt: input.trialStartedAt ?? null,
          pulseTrialPolicyVersion: input.pulseTrialPolicyVersion ?? null,
          pulseTrialRedeemedAt: input.pulseTrialRedeemedAt ?? null,
          scheduledBillingEffectiveAt: input.scheduledBillingEffectiveAt ?? null,
          scheduledBillingPlanCode: input.scheduledBillingPlanCode ?? null,
          usagePlanTransitionAt: input.billingRefUpdatedAt ?? null,
          usagePlanTransitionFromCode: input.billingRefUpdatedAt
            ? "launch_monthly"
            : null,
          usagePlanTransitionKind: input.billingRefUpdatedAt
            ? input.billingPhase === "paid" && input.trialStartedAt
              ? "trial_conversion"
              : "plan_upgrade"
            : null,
          usagePlanTransitionToCode: input.billingRefUpdatedAt
            ? input.billingPlanCode ?? "launch_monthly"
            : null,
          updatedAt:
            input.billingRefBookkeepingUpdatedAt
            ?? input.billingRefUpdatedAt
            ?? periodStart,
        },
        billingStatus: input.billingStatus ?? HostedBillingStatus.active,
        id: "member_123",
        suspendedAt: input.suspendedAt ?? null,
        threadContainer,
        usageCreditBalanceUsdMicros: input.usageCreditBalanceUsdMicros ?? 0n,
        usageCreditLedgerVersion: input.usageCreditLedgerVersion ?? 0n,
      })),
    },
    hostedThreadContainerParticipant: {
      findFirst: vi.fn(async () => input.threadContainerParticipantActive
        ? { participantMemberId: "member_participant" }
        : null),
    },
  };
}

describe("operator-funded allowance accounting", () => {
  it.each(["diagnostic", "member_message"])("records %s provider cost without spending allowance or credits, including replay", async (kind) => {
    const updateMany = vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    const base = createAllowanceTx({
      executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
      hostedAiUsageUpdateMany: updateMany,
      spentUsdMicros: 5000n,
    });
    const tx = { ...base, hostedOperatorTask: { findUnique: vi.fn().mockResolvedValue({
      memberId: "member_123", kind, status: "completed",
      createdAt: new Date("2026-03-29T11:59:00Z"), expiresAt: new Date("2026-03-29T12:09:00Z"),
    }) } };
    const input = { memberId: "member_123", now: new Date("2026-03-29T12:01:00Z"),
      record: { ...BASE_USAGE_RECORD, requestedModel: "gpt-5.6-sol", servedModel: "gpt-5.6-sol", operatorTaskId: `opt_${"a".repeat(64)}` }, tx: tx as never };
    await settleHostedAiUsageForAllowanceTx(input);
    await settleHostedAiUsageForAllowanceTx(input);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      allowanceCostUsdMicros: 0n, allowanceCounted: false,
      allowancePricingSnapshotJson: expect.objectContaining({ fundingSource: "operator_task", providerCostUsdMicros: expect.any(String) }),
    }) }));
    expect(usageCreditMocks.settleHostedUsageCreditForUsageTx).not.toHaveBeenCalled();
    expect(base.hostedAiUsagePeriod.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ spentUsdMicros: expect.anything() }) }));
  });

  it("rejects a task belonging to another member before allowance mutation", async () => {
    const tx = { hostedOperatorTask: { findUnique: vi.fn().mockResolvedValue({ memberId: "member_other" }) } };
    await expect(settleHostedAiUsageForAllowanceTx({
      memberId: "member_123", record: { ...BASE_USAGE_RECORD, operatorTaskId: `opt_${"a".repeat(64)}` }, tx: tx as never,
    })).rejects.toThrow("Invalid request.");
  });
});

// Each write replaces ordinary input pricing; twelve-hour writes cost twice
// thirty-minute writes, before the existing service-tier adjustment.
it.each([
  ["standard", 1n, 1n], ["openai-flex", 1n, 2n], ["openai-priority", 2n, 1n],
] as const)("prices mixed cache lifetimes once on %s", (tokenPricingBasis, numerator, denominator) => {
  const record = {
    ...BASE_USAGE_RECORD, requestedModel: "gpt-6.1-sol", servedModel: "gpt-6.1-sol",
    inputTokens: 200_000, cachedInputTokens: 100_000, cacheWriteTokens: 60_000,
    outputTokens: 0, tokenPricingBasis,
    rawUsageJson: { cacheWrite12hInputTokens: 40_000 },
  };
  const result = priceHostedAiUsageForAllowance(parseAssistantUsageRecord(record));
  // 40k ordinary at $2 + 100k reads at $0.10 + 20k 30m writes at $2.50 + 40k 12h at $5.
  expect(result.costUsdMicros).toBe(340_000n * numerator / denominator);
  expect(result.pricingSnapshot).toMatchObject({
    ratesUsdMicrosPerMillionTokens: { cacheWrite: "2500000", cacheWrite12h: "5000000" },
    tokens: { cacheWrite: "60000", cacheWrite12h: "40000", billableInput: "40000" },
  });
  expect(priceHostedAiUsageForAllowance({ ...record, rawUsageJson: null }).costUsdMicros)
    .toBe(240_000n * numerator / denominator);
});
// Matches the two native Responses completions in assistant-codex-scripted-runtime:
// native usage -> helpers.ts -> parseAssistantUsageRecord -> allowance pricing.
it("prices the native reply lifetime record at the twelve-hour rate", () => {
  const record = parseAssistantUsageRecord({
    ...BASE_USAGE_RECORD, requestedModel: "gpt-6.1-sol", servedModel: "gpt-6.1-sol",
    inputTokens: 200_000, cachedInputTokens: 100_000, cacheWriteTokens: 60_000,
    outputTokens: 14, totalTokens: 200_014,
    rawUsageJson: { cacheWriteInputTokens: 60_000, cacheWrite12hInputTokens: 40_000 },
  });
  expect(priceHostedAiUsageForAllowance(record).costUsdMicros).toBe(340_140n);
});

it("rejects a twelve-hour write subset exceeding aggregate writes", () => {
  expect(() => priceHostedAiUsageForAllowance({
    ...BASE_USAGE_RECORD, cacheWriteTokens: 10, rawUsageJson: { cacheWrite12hInputTokens: 11 },
  })).toThrow("Twelve-hour cache writes exceed total cache writes");
});

it.each([
  { ...BASE_USAGE_RECORD, cacheWriteTokens: 10, rawUsageJson: { cacheWrite12hInputTokens: 11 } },
  { ...BASE_USAGE_RECORD, providerName: "anthropic", tokenPricingBasis: "openai-flex" as const },
])("marks settlement consistency checks after the member read: %#", async record => {
  const update = vi.fn(async () => ({ count: 1 }));
  const tx = createAllowanceTx({ executeRaw: vi.fn(async () => 1), hostedAiUsageUpdateMany: update });
  const error = await settleHostedAiUsageForAllowanceTx({ memberId: "member_123", record, tx: tx as never }).catch(error => error);
  const response = jsonError(error);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "INVALID_REQUEST", message: "Invalid request." } });
  expect(tx.hostedMember.findUnique).toHaveBeenCalledOnce();
  expect(update).not.toHaveBeenCalled();
});

it.each(["storage", "pricing", "operator-missing", "operator-storage"])("preserves settlement failure ownership: %s", async kind => {
  const tx = { ...createAllowanceTx({ executeRaw: vi.fn(async () => 1), hostedAiUsageUpdateMany: vi.fn() }),
    hostedOperatorTask: { findUnique: vi.fn().mockResolvedValue(null) } };
  const failure = new ContractValidationError("Synthetic stored state failure.");
  if (kind === "storage") tx.hostedMember.findUnique.mockRejectedValueOnce(failure);
  if (kind === "operator-storage") tx.hostedOperatorTask.findUnique.mockRejectedValueOnce(failure);
  const record = { ...BASE_USAGE_RECORD,
    ...(kind.startsWith("operator") ? { operatorTaskId: `opt_${"a".repeat(64)}` } : {}),
    ...(kind === "pricing" ? { requestedModel: "synthetic-unpriced", servedModel: "synthetic-unpriced" } : {}),
  };
  const error = await settleHostedAiUsageForAllowanceTx({ memberId: "member_123", record, tx: tx as never }).catch(error => error);
  const response = jsonError(error);
  expect(response.status).toBe(kind === "operator-missing" ? 400 : 500);
  expect(await response.json()).toMatchObject({ error: { code: kind === "operator-missing" ? "INVALID_REQUEST" : "INTERNAL_ERROR" } });
  expect(tx.hostedAiUsage.updateMany).not.toHaveBeenCalled();
});

it.each(["audio", "image", "lob", "tts", "music", "retell", "xai", "gemini", "live", "live-interval", "denied"])("rejects caller pricing inconsistency in %s settlement", async kind => {
  const nullTokens = { cacheWriteTokens: null, cachedInputTokens: null, inputTokens: null,
    outputTokens: null, reasoningTokens: null, totalTokens: null };
  const memberId = "member_123", occurredAt = BASE_USAGE_RECORD.occurredAt;
  let record: AssistantUsageRecord;
  switch (kind) {
    case "audio": record = { ...BASE_USAGE_RECORD, ...nullTokens, provider: "workers-ai", featureKey: "audio-transcription", requestedModel: "@cf/openai/whisper-large-v3-turbo", servedModel: null, usageExtractionSourcePath: "workers-ai.transcribe", usageExtractionVersion: "workers-ai-transcribe-v1", rawUsageJson: { durationMs: 60_000, audioBytes: 1024 } }; break;
    case "image": record = buildAggregateOnlyOpenAiImageUsageRecord(); break;
    case "lob": record = buildHostedLobPhysicalNoteUsageRecord({ memberId, occurredAt: new Date(occurredAt), physicalNoteId: "synthetic-note", providerLetterId: "synthetic-letter", providerCostUsdMicros: 100, providerPricingVersion: "synthetic-pricing" }); break;
    case "tts": record = { ...BASE_USAGE_RECORD, ...nullTokens, provider: "elevenlabs", requestedModel: "eleven_multilingual_v2", servedModel: null, usageExtractionSourcePath: "elevenlabs.text_to_speech", rawUsageJson: { characterCount: 4 } }; break;
    case "music": record = buildHostedElevenLabsMusicUsageRecord({ memberId, occurredAt, model: "music_v2", durationMs: 45_000, providerRequestId: "synthetic-music" }); break;
    case "retell": record = buildHostedRetellPhoneCallUsageRecord({ memberId, occurredAt: new Date(occurredAt), combinedCostUsdMicros: 100, phoneCallId: "synthetic-call", providerCallId: "synthetic-provider-call" }); break;
    case "xai": record = parseAssistantUsageRecord(HOSTED_XAI_SEARCH_USAGE_WIRE_FIXTURE.usage); break;
    case "gemini": record = buildHostedGeminiVideoAnalysisUsageRecord({ memberId, occurredAt, model: "gemini-3.8-flash", providerRequestId: "synthetic-video", usage: { promptTokenCount: 320, candidatesTokenCount: 80, totalTokenCount: 400 } }); break;
    case "live":
    case "live-interval": record = buildHostedLiveUsageRecord({ memberId, occurredAt, sessionId: "synthetic-live", startDurationMs: 0, endDurationMs: 60_000 }); break;
    default: record = { ...BASE_USAGE_RECORD, providerName: "anthropic" };
  }
  record = { ...record, tokenPricingBasis: "openai-flex" };
  if (kind === "live-interval") record = { ...record, tokenPricingBasis: "standard", rawUsageJson: { startDurationMs: 1000, endDurationMs: 999 } };
  const update = vi.fn(async () => ({ count: 1 }));
  const tx = createAllowanceTx({ executeRaw: vi.fn(async () => 1), hostedAiUsageUpdateMany: update });
  if (kind === "denied") tx.hostedMember.findUnique.mockResolvedValueOnce({ billingRef: null, billingStatus: HostedBillingStatus.not_started, suspendedAt: null, threadContainer: null } as never);
  // The route's structural parser accepts these records; settlement owns the remaining constraints.
  if (kind !== "lob" && kind !== "retell") record = parseAssistantUsageRecord(record);
  const error = await settleHostedAiUsageForAllowanceTx({ memberId, record, tx: tx as never }).catch(error => error);
  const response = jsonError(error);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "INVALID_REQUEST", message: "Invalid request." } });
  expect(tx.hostedMember.findUnique).toHaveBeenCalledOnce();
  expect(update).not.toHaveBeenCalled();
});

it("resolves family sponsorship in memory from preloaded accountGroupMemberships without an extra DB lookup", async () => {
  const periodStart = new Date("2026-03-10T00:00:00.000Z");
  const periodEnd = new Date("2026-04-10T00:00:00.000Z");
  const familyFindFirst = vi.fn(async () => {
    throw new Error("Should not query hostedAccountGroupMembership when preloaded on memberState.");
  });
  const basePrisma = {
    hostedAccountGroupMembership: { findFirst: familyFindFirst },
    hostedAiUsagePeriod: { findUnique: vi.fn(async () => null) },
    hostedMember: { findUnique: vi.fn() },
  };

  // 1. Preloaded active Family Edge sponsorship resolves in memory in DB-ordered precedence (first active sponsored row wins).
  const sponsoredDecision = await readHostedAiUsageGate({
    memberId: "member_family",
    memberState: {
      accountGroupMemberships: [
        {
          group: {
            billingRef: {
              currentBillingPhase: "paid",
              currentBillingPlanCode: "launch_family_monthly",
              currentPeriodEnd: periodEnd,
              currentPeriodStart: periodStart,
            },
            billingStatus: HostedBillingStatus.active,
            suspendedAt: null,
          },
          planCode: "edge",
          status: "active",
          usagePlanTransitionAt: null,
          usagePlanTransitionFromCode: null,
          usagePlanTransitionKind: null,
          usagePlanTransitionToCode: null,
        },
        {
          group: {
            billingRef: {
              currentBillingPhase: "paid",
              currentBillingPlanCode: "launch_family_monthly",
              currentPeriodEnd: periodEnd,
              currentPeriodStart: periodStart,
            },
            billingStatus: HostedBillingStatus.active,
            suspendedAt: null,
          },
          planCode: "max",
          status: "active",
          usagePlanTransitionAt: null,
          usagePlanTransitionFromCode: null,
          usagePlanTransitionKind: null,
          usagePlanTransitionToCode: null,
        },
      ],
      billingRef: null,
      billingStatus: HostedBillingStatus.not_started,
      suspendedAt: null,
      threadContainer: null,
      usageCreditBalanceUsdMicros: 0n,
      usageCreditLedgerVersion: 0n,
    },
    now: new Date("2026-03-15T00:00:00.000Z"),
    prisma: basePrisma as never,
  });
  expect(sponsoredDecision).toMatchObject({
    allowed: true,
    allowanceSource: "family_sponsored_plan",
    limitUsdMicros: FAMILY_EDGE_ALLOWANCE_USD_MICROS,
    periodEnd,
    periodStart,
  });

  // 2. Preloaded empty memberships skips the family sponsorship lookup too.
  const starterDecision = await readHostedAiUsageGate({
    memberId: "member_starter",
    memberState: {
      accountGroupMemberships: [],
      billingRef: null,
      billingStatus: HostedBillingStatus.active,
      suspendedAt: null,
      threadContainer: null,
      usageCreditBalanceUsdMicros: 1_000_000n,
      usageCreditLedgerVersion: 1n,
    },
    now: new Date("2026-03-15T00:00:00.000Z"),
    prisma: basePrisma as never,
  });
  expect(starterDecision.allowed).toBe(true);
  expect(familyFindFirst).not.toHaveBeenCalled();

  // 3. When accountGroupMemberships is omitted (partial caller), falls back to DB query cleanly.
  const fallbackFindFirst = vi.fn(async () => null);
  const fallbackDecision = await readHostedAiUsageGate({
    memberId: "member_fallback",
    memberState: {
      billingRef: null,
      billingStatus: HostedBillingStatus.active,
      suspendedAt: null,
      threadContainer: null,
      usageCreditBalanceUsdMicros: 1_000_000n,
      usageCreditLedgerVersion: 1n,
    },
    now: new Date("2026-03-15T00:00:00.000Z"),
    prisma: {
      ...basePrisma,
      hostedAccountGroupMembership: { findFirst: fallbackFindFirst },
    } as never,
  });
  expect(fallbackDecision.allowed).toBe(true);
  expect(fallbackFindFirst).toHaveBeenCalledOnce();
});

it("rejects contradictory token buckets where cached + cache-write exceeds input tokens", () => {
  expect(() =>
    priceHostedAiUsageForAllowance({
      ...BASE_USAGE_RECORD,
      cachedInputTokens: 90_000,
      cacheWriteTokens: 30_000,
      inputTokens: 100_000,
      outputTokens: 500,
      requestedModel: "gpt-6.2-sol",
      servedModel: "gpt-6.2-sol",
      rawUsageJson: {
        cachedInputTokens: 90_000,
        cacheWriteInputTokens: 30_000,
        inputTokens: 100_000,
        outputTokens: 500,
      },
      usageExtractionSourcePath: "rawResponse.completed.usage",
    }),
  ).toThrow(ContractValidationError);
});

it("keeps operator-funded malformed image generation out of member allowance", async () => {
  const updateMany = vi.fn().mockResolvedValueOnce({ count: 1 });
  const base = createAllowanceTx({
    executeRaw: vi.fn<AllowanceExecuteRaw>(async () => 1),
    hostedAiUsageUpdateMany: updateMany,
    spentUsdMicros: 5_000n,
  });
  const tx = {
    ...base,
    hostedOperatorTask: {
      findUnique: vi.fn().mockResolvedValue({
        memberId: "member_123",
        kind: "diagnostic",
        status: "completed",
        createdAt: new Date("2026-03-29T11:59:00Z"),
        expiresAt: new Date("2026-03-29T12:09:00Z"),
      }),
    },
  };
  const [malformedImageRecord] = buildMalformedOpenAiImageUsageRecords();
  expect(malformedImageRecord).toBeDefined();
  const settled = await settleHostedAiUsageForAllowanceTx({
    memberId: "member_123",
    now: new Date("2026-03-29T12:01:00Z"),
    record: {
      ...malformedImageRecord!,
      operatorTaskId: `opt_${"b".repeat(64)}`,
    },
    tx: tx as never,
  });
  expect(settled.platformAiUsageAllowedAfter).toBe(true);
  expect(updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        allowanceCostUsdMicros: 0n,
        allowanceCounted: false,
        allowancePricingSnapshotJson: expect.objectContaining({
          fundingSource: "operator_task",
        }),
      }),
    }),
  );
  expect(base.hostedAiUsagePeriod.update).not.toHaveBeenCalled();
});
