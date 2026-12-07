import { sanitizeHostedOnboardingLogString } from "../src/lib/hosted-onboarding/http";
import {
  checkProviderWebhookSubscription,
  describeProviderWebhookError,
  describeProviderWebhookProblem,
  PROVIDER_WEBHOOK_ADAPTERS,
  type ProviderWebhookAdapter,
  type ProviderWebhookEnv,
  type ProviderWebhookProblem,
} from "../src/lib/hosted-operational-alert/provider-webhook-subscriptions";

/**
 * Owner-run with production credentials in the environment. Prints how each
 * provider's live webhook subscription differs from Murph's code-owned list;
 * with `--apply`, adds the missing types to the existing subscription and
 * checks again. It never creates an endpoint or removes a type a subscription
 * names; a Telegram webhook on Telegram's default set gets the listed types.
 * Returns whether every configured provider ends in sync.
 */
export async function syncProviderWebhooks(input: {
  adapters?: readonly ProviderWebhookAdapter[];
  apply: boolean;
  env?: ProviderWebhookEnv;
  log?: (line: string) => void;
}): Promise<boolean> {
  const env = input.env ?? process.env;
  const log = input.log ?? console.log;
  let inSync = true;
  for (const adapter of input.adapters ?? PROVIDER_WEBHOOK_ADAPTERS) {
    const check = () => checkProviderWebhookSubscription(adapter, { env });
    let problems = await check();
    if (problems === null) {
      log(`${adapter.provider}: skipped; no credential for it in this environment.`);
      continue;
    }
    report(adapter.provider, problems, log);
    if (input.apply && problems.length > 0 && !problems.some((problem) => problem.kind === "unavailable")) {
      try {
        log(`${adapter.provider}: ${await adapter.sync({ env })}`);
      } catch (error) {
        log(`${adapter.provider}: apply failed, ${describeProviderWebhookError(error)}: ${readErrorMessage(error)}`);
      }
      problems = await check() ?? [];
      report(adapter.provider, problems, log);
    }
    inSync &&= problems.length === 0;
  }
  return inSync;
}

function report(provider: string, problems: readonly ProviderWebhookProblem[], log: (line: string) => void): void {
  if (problems.length === 0) {
    log(`${provider}: in sync with the code-owned list.`);
  }
  for (const problem of problems) {
    log(describeProviderWebhookProblem(problem));
  }
}

function readErrorMessage(error: unknown): string {
  return sanitizeHostedOnboardingLogString(error instanceof Error ? error.message : String(error)) ?? "unknown error";
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  syncProviderWebhooks({ apply: process.argv.includes("--apply") }).then((inSync) => {
    if (!inSync) process.exitCode = 1;
  }, (error: unknown) => {
    console.error(readErrorMessage(error));
    process.exitCode = 1;
  });
}
