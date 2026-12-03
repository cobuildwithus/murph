import { it } from "vitest";

import { checkCallbackRoundTrip } from "../helpers/web-callback-round-trip.ts";

it.each(["ML-DSA-65", "ES256"] as const)("authenticates %s callbacks in workerd", checkCallbackRoundTrip);
