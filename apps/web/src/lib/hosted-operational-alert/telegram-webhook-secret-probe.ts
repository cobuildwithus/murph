import "server-only";

/**
 * The HTTP status Murph's own live Telegram webhook gives `secret`. The route
 * checks the secret before it reads the body, so this empty body gets 400 for
 * the right secret and 401 for a wrong one, and no update is processed either
 * way. `setWebhook` replaces the secret and `getWebhookInfo` never shows it,
 * so this is the only proof that a resent secret is the deployed one.
 */
export async function probeTelegramWebhookSecret(input: {
  secret: string;
  signal?: AbortSignal;
  timeoutMs: number;
  url: string;
}): Promise<number> {
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const response = await fetch(input.url, {
    body: "",
    headers: { "x-telegram-bot-api-secret-token": input.secret },
    method: "POST",
    signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
  });
  return response.status;
}
