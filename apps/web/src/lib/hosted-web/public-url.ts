import { hostedOnboardingError } from "../hosted-onboarding/errors";
import {
  type HostedExecutionBaseUrlNormalizationOptions,
  normalizeHostedExecutionBaseUrl,
  normalizeHostedExecutionString,
} from "@murphai/hosted-execution/env";

import { normalizeNullableString } from "../primitives";

type EnvSource = Readonly<Record<string, string | undefined>>;

export function resolveHostedPublicBaseUrl(
  source: EnvSource = process.env,
): string | null {
  return resolveHostedPublicUrl(readHostedPublicBaseUrl, source);
}

export function readHostedPublicBaseUrl(
  source: EnvSource = process.env,
): string | null {
  return (
    normalizeConfiguredPublicBaseUrl(source.HOSTED_ONBOARDING_PUBLIC_BASE_URL)
    ?? normalizeConfiguredPublicBaseUrl(source.HOSTED_WEB_BASE_URL)
    ?? readHostedWebVercelProductionBaseUrl(source, {
      allowHttpLocalhost: true,
      requireOriginOnly: true,
    })
  );
}

export function resolveHostedPublicOrigin(
  source: EnvSource = process.env,
): string | null {
  return resolveHostedPublicUrl(readHostedPublicOrigin, source);
}

export function readHostedPublicOrigin(
  source: EnvSource = process.env,
): string | null {
  const baseUrl = readHostedPublicBaseUrl(source);
  return baseUrl ? new URL(baseUrl).origin : null;
}

export function resolveHostedDeviceSyncPublicBaseUrl(
  source: EnvSource = process.env,
): string | null {
  return resolveHostedPublicUrl(readHostedDeviceSyncPublicBaseUrl, source);
}

export function readHostedDeviceSyncPublicBaseUrl(
  source: EnvSource = process.env,
): string | null {
  return normalizeConfiguredBaseUrl(source.DEVICE_SYNC_PUBLIC_BASE_URL)
    ?? appendHostedPath(readHostedPublicOrigin(source), "/api/device-sync");
}

function appendHostedPath(
  origin: string | null,
  pathname: string,
): string | null {
  if (!origin) {
    return null;
  }

  return new URL(pathname, `${origin}/`).toString().replace(/\/$/u, "");
}

function resolveHostedPublicUrl(
  read: (source: EnvSource) => string | null,
  source: EnvSource,
): string | null {
  try {
    return read(source);
  } catch {
    return null;
  }
}

function normalizeConfiguredBaseUrl(value: string | null | undefined): string | null {
  const normalized = normalizeNullableString(value);

  if (!normalized) {
    return null;
  }

  return normalizeHostedExecutionBaseUrl(normalized, {
    allowHttpLocalhost: true,
  });
}

function normalizeConfiguredPublicBaseUrl(value: string | null | undefined): string | null {
  const normalized = normalizeNullableString(value);

  if (!normalized) {
    return null;
  }

  return normalizeHostedExecutionBaseUrl(normalized, {
    allowHttpLocalhost: true,
    requireOriginOnly: true,
  });
}

function readHostedWebVercelProductionBaseUrl(
  source: EnvSource,
  options?: HostedExecutionBaseUrlNormalizationOptions,
): string | null {
  const productionUrl = normalizeHostedExecutionString(source.VERCEL_PROJECT_PRODUCTION_URL);

  if (!productionUrl) {
    return null;
  }

  const normalizedInput = /^[a-z][a-z\d+.-]*:\/\//iu.test(productionUrl)
    ? productionUrl
    : `https://${productionUrl}`;

  return normalizeHostedExecutionBaseUrl(normalizedInput, options);
}

export function requireHostedOnboardingPublicBaseUrl(): string {
  const publicBaseUrl = readHostedPublicBaseUrl();

  if (!publicBaseUrl) {
    throw hostedOnboardingError({
      code: "HOSTED_ONBOARDING_PUBLIC_BASE_URL_REQUIRED",
      message: "HOSTED_ONBOARDING_PUBLIC_BASE_URL must be configured before invite links can be sent.",
      httpStatus: 500,
    });
  }

  return publicBaseUrl;
}
