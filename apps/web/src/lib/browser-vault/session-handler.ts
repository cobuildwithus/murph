import { after } from "next/server";

export function scheduleBrowserVaultRefresh(userId: string) {
  async function refresh() {
    try {
      const { signalHostedBrowserVaultRefreshRuntime } = await import(
        "@/src/lib/hosted-orchestration/signal-runtime"
      );
      await signalHostedBrowserVaultRefreshRuntime({ userId });
    } catch {
      // Browser-vault freshness is a best-effort derived read-model refresh.
    }
  }
  try {
    after(refresh);
  } catch {
    void refresh();
  }
}
