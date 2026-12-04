import { it } from "vitest";
import { handleRuntimeRootRewrap } from "../../src/worker/route-handlers/runtime-root-rewrap.ts";
import { assertRuntimeRewrapRoundTrip, runtimeRewrapFixture } from "../helpers/runtime-root-rewrap.ts";

it("self-checks a runtime rewrap in workerd and signs a verifiable receipt", async () => {
  const fixture = await runtimeRewrapFixture();
  const { capability, envelope, environment } = fixture;
  const request = new Request("https://worker.invalid", { method: "POST", body: JSON.stringify({ capability, envelope }) });
  await assertRuntimeRewrapRoundTrip(fixture, await handleRuntimeRootRewrap(request, environment));
});
