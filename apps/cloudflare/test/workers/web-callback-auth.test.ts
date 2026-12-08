import { it } from "vitest";

import { checkCallbackRoundTrip } from "../helpers/web-callback-round-trip.ts";

it("authenticates ML-DSA-65 callbacks in workerd", checkCallbackRoundTrip);
