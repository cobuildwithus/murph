export function normalizePhoneNumber(value: string | null | undefined): string | null {
  const normalized = normalizeNullablePhoneString(value);

  if (!normalized) {
    return null;
  }

  const compact = normalized.replace(/[\s().-]+/gu, "");
  const digits = compact.replace(/^(?:00|\+)/u, "");
  return /^[1-9]\d{6,14}$/u.test(digits) ? `+${digits}` : null;
}

export function normalizePhoneNumberForCountry(
  value: string | null | undefined,
  countryDialCode: string,
): string | null {
  const normalized = normalizeNullablePhoneString(value);

  if (!normalized) {
    return null;
  }

  const dialCode = normalizeCountryDialCode(countryDialCode);
  if (!dialCode) {
    return normalizePhoneNumber(normalized);
  }

  if (normalized.startsWith("+") || normalized.startsWith("00")) {
    return validateCountryPhoneLength(normalizePhoneNumber(normalized), dialCode);
  }

  const digits = normalized.replace(/[^\d]+/gu, "");
  const internationalNumber = normalizePhoneNumber(`+${digits}`);
  if (internationalNumber?.startsWith(dialCode)) {
    return validateCountryPhoneLength(internationalNumber, dialCode);
  }

  const nationalDigits = dialCode === "+1" ? digits : digits.replace(/^0+/u, "");
  return validateCountryPhoneLength(normalizePhoneNumber(`${dialCode}${nationalDigits}`), dialCode);
}

function validateCountryPhoneLength(number: string | null, dialCode: string): string | null {
  if (dialCode === "+1" && number?.startsWith("+1") && number.length !== 12) {
    return null;
  }
  return number;
}

export function maskPhoneNumber(value: string | null | undefined): string {
  const normalized = normalizePhoneNumber(value);

  if (!normalized) {
    return "your number";
  }

  return `*** ${normalized.slice(-4)}`;
}

function normalizeNullablePhoneString(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim();
  return normalized ? normalized : null;
}

function normalizeCountryDialCode(value: string | null | undefined): string | null {
  const normalized = normalizeNullablePhoneString(value);

  if (!normalized) {
    return null;
  }

  const compact = normalized.replace(/[\s()-]+/gu, "");
  return /^\+[1-9]\d{0,3}$/u.test(compact) ? compact : null;
}
