import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("checks retired identifiers on every deploy surface and limits EC signing checks to callback owners", () => {
  const root = mkdtempSync(path.join(tmpdir(), "hosted-crypto-guard-"));
  const script = path.join(root, "scripts/check-hosted-crypto-hardcut.mjs");
  const write = (file: string, content: string) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const run = () => spawnSync(process.execPath, [script], { encoding: "utf8" });
  try {
    mkdirSync(path.dirname(script));
    copyFileSync(new URL("./check-hosted-crypto-hardcut.mjs", import.meta.url), script);
    write("apps/web/src/lib/apple-push/send.ts", 'const alg = "ES256";');
    write("apps/cloudflare/src/worker/route-handlers/browser-vault-session.ts", 'const v1 = { kty: "EC", crv: "P-256" };');
    expect(run().status).toBe(0);

    const targets = [
      "apps/web/src/crypto.ts", "packages/runtime-state/src/crypto.ts", "scripts/hosted-local.ts",
      ".github/workflows/deploy.yml", "apps/cloudflare/DEPLOY.md", "apps/web/README.md",
      ".env.example", "apps/web/.env.example", "apps/cloudflare/.dev.vars.example",
    ];
    for (const file of targets) {
      write(file, "p256-ecdh-aesgcm\nGCP-KMS-EC-P256-SHA256\nHOSTED_CRYPTO_LOCAL_AUTHORITY_SIGN_PRIVATE_JWK");
    }
    const owners = [
      "packages/hosted-execution/src/callback-signing-keys.ts",
      "apps/cloudflare/src/web-callback-auth.ts",
      "apps/web/src/lib/hosted-execution/cloudflare-callback-auth.ts",
    ];
    for (const file of owners) write(file, 'const kty = "EC";\nconst alg = "ES256";\nconst name = "ECDSA";');
    const result = run();
    expect(result.status).toBe(1);
    for (const file of targets) {
      for (const line of [1, 2, 3]) expect(result.stderr).toContain(`${file}:${line}: retired hosted crypto`);
    }
    for (const file of owners) {
      for (const line of [1, 2, 3]) expect(result.stderr).toContain(`${file}:${line}: retired EC callback signing`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
