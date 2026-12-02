import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertRecoveryWorkerVersion,
  assertRetiredInferenceSecretsRemoved,
  hasRetiredInferenceSecrets,
  RETIRED_WORKER_SECRET_NAMES,
  readExpectedWorkerSecrets,
} from "../scripts/deploy-retired-inference-secrets.ts";

import {
  buildHostedWorkerSecretsPayload,
  HOSTED_WORKER_OPTIONAL_SECRET_NAMES,
  HOSTED_WORKER_REQUIRED_SECRET_NAMES,
} from "../scripts/deploy-automation/secrets.ts";

const directories: string[] = [];
const retained = [
  { name: "OPENAI_API_KEY", type: "secret_text" },
  { name: "OPTIONAL_UNDECLARED_SECRET", type: "secret_text" },
  { name: "HOSTED_PRIVATE_MEDIA_CAPABILITY_SECRET", type: "secret_text" },
  { name: "CRYPTO_KEY", type: "secret_key" },
  { name: "DEVICE_SYNC_SECRET", type: "secret_text" },
  { name: "HOSTED_EXECUTION_AUTOMATION_RECIPIENT_PRIVATE_JWK", type: "secret_text" },
  { name: "HOSTED_EXECUTION_PLATFORM_ENVELOPE_KEY", type: "secret_text" },
];
const retired = RETIRED_WORKER_SECRET_NAMES.map(name => ({ name, type: "secret_text" }));
const baseline = { id: "baseline-version", resources: { bindings: [...retained, ...retired] } };

afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

describe("known inactive Worker recovery", () => {
  const recovery = { ...baseline, id: "recovery-version", annotations: { "workers/tag": "known-inactive-tag" }, metadata: { created_on: "2026-01-02T00:00:00Z" } };
  const input = {
    currentVersion: baseline, currentVersionId: baseline.id,
    currentDeploymentCreatedOn: "2026-01-01T00:00:00Z",
    recoveryVersion: recovery, recoveryVersionId: recovery.id, recoveryVersionTag: "known-inactive-tag",
  };

  it.each([undefined, null, {}, { created_on: "invalid" }, { created_on: 123 },
    { created_on: "2025-12-31T00:00:00Z" }, { created_on: "2026-01-01T00:00:00Z" },
  ])("rejects unproven or previously activated recovery chronology %#", metadata => {
    expect(() => assertRecoveryWorkerVersion({ ...input, recoveryVersion: { ...recovery, metadata } }))
      .toThrow("never-activated provenance is unproven");
  });

  it.each(["", "invalid", "2026-01-03T00:00:00Z"])("rejects missing deployment chronology or a later rollback %#", currentDeploymentCreatedOn => {
    expect(() => assertRecoveryWorkerVersion({ ...input, currentDeploymentCreatedOn }))
      .toThrow("never-activated provenance is unproven");
  });

  it("matches all optional, crypto, and retired secret names and types without reading values or unrelated config", () => {
    const bindings = [...retained, ...retired].reverse().map(binding => ({
      ...binding,
      get text(): never { throw new Error("Secret values must not be read."); },
      get key(): never { throw new Error("Secret values must not be read."); },
    }));
    expect(() => assertRecoveryWorkerVersion({
      ...input,
      currentVersion: { ...baseline, resources: { bindings: [{ name: "SOURCE_RECEIPT", type: "plain_text", text: "current-source" }, ...[...bindings].reverse()] } },
      recoveryVersion: { ...recovery, resources: { bindings: [...bindings, { name: "DIFFERENT_CONFIG", type: "plain_text", text: "recovery-source" }] } },
    })).not.toThrow();
  });

  it("rejects the current version even when its tag and complete inventory match", () => {
    expect(() => assertRecoveryWorkerVersion({ ...input, recoveryVersionId: baseline.id,
      recoveryVersion: { ...recovery, id: baseline.id } })).toThrow("version identity or tag differs");
  });

  it.each(["", " \t", "different-tag"])("rejects an empty or changed requested tag %#", recoveryVersionTag => {
    expect(() => assertRecoveryWorkerVersion({ ...input, recoveryVersionTag })).toThrow("version identity or tag differs");
  });

  it.each([
    undefined, null, [], {}, { "workers/tag": null }, { "workers/tag": 7 },
    { "workers/tag": "different-tag" }, { "workers/tag": "known-inactive-tag " },
  ])("requires the exact top-level recovery annotation %#", annotations => {
    expect(() => assertRecoveryWorkerVersion({ ...input,
      recoveryVersion: { ...recovery, annotations, metadata: { annotations: recovery.annotations } },
    })).toThrow("version identity or tag differs");
  });

  it.each(["current", "recovery"] as const)("rejects malformed %s version inventories", side => {
    for (const version of [
      undefined, null, [], {}, { id: "different-version", resources: baseline.resources },
      { resources: {} }, { resources: { bindings: [null] } },
      { resources: { bindings: [{ name: " ", type: "secret_text" }] } },
      { resources: { bindings: [{ name: "KEY", type: "secret_text " }] } },
      { resources: { bindings: [retained[0], retained[0]] } },
      { resources: { bindings: [{ name: "VENICE_API_KEY", type: "plain_text" }] } },
    ]) {
      const invalidVersion = version && !Array.isArray(version)
        ? { id: side === "current" ? baseline.id : recovery.id, annotations: recovery.annotations, ...version }
        : version;
      expect(() => assertRecoveryWorkerVersion({ ...input,
        ...(side === "current" ? { currentVersion: invalidVersion } : { recoveryVersion: invalidVersion }),
      })).toThrow("Cannot safely retire");
    }
  });

  it.each(["", " padded-version", "padded-version "])("rejects invalid expected version IDs %#", versionId => {
    expect(() => assertRecoveryWorkerVersion({ ...input, currentVersionId: versionId,
      currentVersion: { ...baseline, id: versionId } })).toThrow("Cannot safely retire");
    expect(() => assertRecoveryWorkerVersion({ ...input, recoveryVersionId: versionId,
      recoveryVersion: { ...recovery, id: versionId } })).toThrow("Cannot safely retire");
  });

  it.each([
    [...retained, ...retired, { name: "EXTRA_SECRET", type: "secret_text" }],
    [...retained.slice(1), ...retired],
    [...retained, retired[0]],
    [...retained.slice(1), ...retired, { name: "REPLACEMENT_SECRET", type: "secret_text" }],
    [...retained.map(binding => ({ ...binding, type: "secret_key" })), ...retired],
    [...retained, ...retired.map(binding => ({ ...binding, type: "secret_key" }))],
  ].map(bindings => ({ bindings })))("rejects extra, missing, replaced, or changed secret types including retired names %#", ({ bindings }) => {
    expect(() => assertRecoveryWorkerVersion({ ...input,
      recoveryVersion: { ...recovery, resources: { bindings } },
    })).toThrow("secret inventory differs");
  });
});

describe("retired inference secret upload", () => {
  it("ignores stale private workflow inputs and keeps retired names out of the deploy contract", async () => {
    const source = Object.fromEntries([
      ...HOSTED_WORKER_REQUIRED_SECRET_NAMES,
      ...HOSTED_WORKER_OPTIONAL_SECRET_NAMES,
      ...RETIRED_WORKER_SECRET_NAMES,
    ].map(name => [name, "synthetic-configured-value"]));
    const payload = buildHostedWorkerSecretsPayload(source);
    for (const name of RETIRED_WORKER_SECRET_NAMES) {
      expect(HOSTED_WORKER_REQUIRED_SECRET_NAMES).not.toContain(name);
      expect(HOSTED_WORKER_OPTIONAL_SECRET_NAMES).not.toContain(name);
      expect(payload).not.toHaveProperty(name);
    }
    const input = await fixture();
    await writeFile(input.secretsFilePath, JSON.stringify(payload));
    const expected = await readExpectedWorkerSecrets({
      ...input, currentVersion: baseline, currentVersionId: baseline.id,
    });
    expect(expected.has("DEVICE_SYNC_SECRET")).toBe(true);
    expect(expected.has("HOSTED_EXECUTION_AUTOMATION_RECIPIENT_PRIVATE_JWK")).toBe(true);
    expect(expected.has("HOSTED_EXECUTION_PLATFORM_ENVELOPE_KEY")).toBe(true);
  });

  it.each([false, true])("preserves canonical config and every retained secret with synchronization=%s", async synchronize => {
    const input = await fixture();
    const payload = { OPENAI_API_KEY: "synthetic-rotation", NEW_SECRET: "synthetic-new" };
    await writeFile(input.secretsFilePath, JSON.stringify(payload));
    const result = await readExpectedWorkerSecrets({
      ...input, currentVersion: baseline, currentVersionId: baseline.id,
      secretsFilePath: synchronize ? input.secretsFilePath : undefined,
    });
    expect(JSON.parse(await readFile(input.configPath, "utf8"))).toEqual(input.config);
    const bindings = synchronize ? [...retained, { name: "NEW_SECRET", type: "secret_text" }] : retained;
    expect(() => assertRetiredInferenceSecretsRemoved({ id: "uploaded-version", resources: { bindings } }, "uploaded-version", result)).not.toThrow();
  });

  it.each(["disabled", "empty", "partial", "full"] as const)("uses pinned Wrangler's actual upload serializer with required secrets and %s synchronization", async mode => {
    const input = await fixture();
    const payload: Record<string, string> = mode === "disabled" || mode === "empty" ? {} : {
      OPENAI_API_KEY: "synthetic-rotation", NEW_SECRET: "synthetic-new",
      ...(mode === "full" ? { HOSTED_PRIVATE_MEDIA_CAPABILITY_SECRET: "synthetic-signing-rotation" } : {}),
    };
    if (mode === "full") input.config.secrets.required.push("NEW_SECRET");
    await writeFile(input.configPath, JSON.stringify(input.config));
    await writeFile(input.secretsFilePath, JSON.stringify(payload));
    const secretsFilePath = mode === "disabled" ? undefined : input.secretsFilePath;
    await readExpectedWorkerSecrets({ ...input, secretsFilePath, currentVersion: baseline, currentVersionId: baseline.id });
    const outfile = path.join(path.dirname(input.configPath), "upload.multipart");
    const manifest = createRequire(import.meta.url).resolve("wrangler/package.json");
    const { bin } = JSON.parse(await readFile(manifest, "utf8"));
    await promisify(execFile)(process.execPath, [
      path.resolve(path.dirname(manifest), bin.wrangler),
      "versions", "upload", "--dry-run", "--config", input.configPath,
      ...(secretsFilePath ? ["--secrets-file", secretsFilePath] : []), "--outfile", outfile,
    ], {
      cwd: path.dirname(input.configPath),
      env: { PATH: process.env.PATH, WRANGLER_WRITE_LOGS: "false", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
    });
    const multipart = await readFile(outfile, "utf8");
    const boundary = multipart.slice(2, multipart.indexOf("\r\n"));
    const form = await new Response(multipart, { headers: { "content-type": `multipart/form-data; boundary=${boundary}` } }).formData();
    const metadata = JSON.parse(String(form.get("metadata")));
    expect(metadata.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(metadata.bindings.every((binding: object) => !("version_id" in binding))).toBe(true);
    expect(metadata.bindings).toEqual(expect.arrayContaining([
      ...Object.entries(payload).map(([name, text]) => ({ name, type: "secret_text", text })),
      ...input.config.secrets.required.filter(name => !(name in payload)).map(name => ({ name, type: "inherit" })),
      { name: "SOURCE_RECEIPT", type: "plain_text", text: "synthetic-source" },
    ]));
    expect(metadata.bindings.some((binding: { name: string }) => retired.some(entry => entry.name === binding.name))).toBe(false);
    expect(metadata.containers).toEqual([{ class_name: "RunnerContainer", name: "synthetic-worker-runnercontainer" }]);
    expect(metadata.main_module).toBe("worker.js");
    expect(JSON.parse(await readFile(input.configPath, "utf8"))).toEqual(input.config);
  });

  it.each([
    undefined,
    { id: baseline.id, resources: {} },
    { ...baseline, id: "different-version" },
    { id: baseline.id, resources: { bindings: [null] } },
    { id: baseline.id, resources: { bindings: [{ name: "BAD", type: 1 }] } },
    { id: baseline.id, resources: { bindings: [{ name: "BAD", type: "secret_text " }] } },
    { id: baseline.id, resources: { bindings: [{ name: " ", type: "secret_text" }] } },
    { id: baseline.id, resources: { bindings: [retained[0], retained[0]] } },
  ])("rejects malformed or mismatched baseline metadata %#", async currentVersion => {
    const input = await fixture();
    await expect(readExpectedWorkerSecrets({ ...input, currentVersion, currentVersionId: baseline.id })).rejects.toThrow("Cannot safely retire");
  });

  it.each([...RETIRED_WORKER_SECRET_NAMES])("rejects reintroducing %s in the synchronized payload", async name => {
    const input = await fixture();
    await writeFile(input.secretsFilePath, JSON.stringify({ [name]: "synthetic-retired" }));
    await expect(readExpectedWorkerSecrets({ ...input, currentVersion: baseline, currentVersionId: baseline.id })).rejects.toThrow("Cannot safely retire");
  });

  it.each(["null", "[]", '{"OPENAI_API_KEY":null}', '{"OPENAI_API_KEY":"synthetic-private-fragment"'])
    ("rejects malformed synchronized payloads without exposing their content %#", async content => {
      const input = await fixture();
      await writeFile(input.secretsFilePath, content);
      await expect(readExpectedWorkerSecrets({ ...input, currentVersion: baseline, currentVersionId: baseline.id }))
        .rejects.toThrow(/^Cannot safely retire inference secrets: invalid Worker binding inventory or upload configuration\.$/u);
    });

  it.each(["MISSING_REQUIRED_SECRET", "VENICE_API_KEY", "VERCEL_AI_API_KEY"])("rejects required %s before publishing a config that requires an absent or retired secret", async name => {
    const input = await fixture();
    input.config.secrets.required.push(name);
    await writeFile(input.configPath, JSON.stringify(input.config));
    await expect(readExpectedWorkerSecrets({ ...input, currentVersion: baseline, currentVersionId: baseline.id })).rejects.toThrow("Cannot safely retire");
  });

  it.each([
    [...retained, ...retired],
    retained.slice(1),
    [...retained, { name: "UNEXPECTED_SECRET", type: "secret_text" }],
    retained.map(binding => ({ ...binding, type: "plain_text" })),
  ].map(bindings => ({ bindings })))("rejects uploaded secret loss, reintroduction, or drift %#", ({ bindings }) => {
    expect(() => assertRetiredInferenceSecretsRemoved({ id: "uploaded-version", resources: { bindings } }, "uploaded-version", new Map(retained.map(binding => [binding.name, binding.type])))).toThrow("inventory differs");
  });

  it("accepts an already-clean baseline without inventing missing retired keys", async () => {
    const input = await fixture();
    const result = await readExpectedWorkerSecrets({ ...input, currentVersion: { ...baseline, resources: { bindings: retained } }, currentVersionId: baseline.id });
    expect([...result]).toEqual(retained.map(binding => [binding.name, binding.type]));
  });

  it("identifies retired bindings without treating retained optional or crypto secrets as retired", () => {
    expect(hasRetiredInferenceSecrets(baseline, baseline.id)).toBe(true);
    expect(hasRetiredInferenceSecrets({ ...baseline, resources: { bindings: retained } }, baseline.id)).toBe(false);
  });
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "murph-retired-secrets-"));
  directories.push(directory);
  const configPath = path.join(directory, "wrangler.jsonc");
  const secretsFilePath = path.join(directory, "secrets.json");
  const config = {
    name: "synthetic-worker", main: "worker.js", compatibility_date: "2026-05-18",
    containers: [{ class_name: "RunnerContainer", image: "docker.io/library/alpine:3.23", max_instances: 1 }],
    durable_objects: { bindings: [{ name: "RUNNER", class_name: "RunnerContainer" }] },
    vars: { SOURCE_RECEIPT: "synthetic-source" },
    secrets: { required: ["OPENAI_API_KEY", "HOSTED_PRIVATE_MEDIA_CAPABILITY_SECRET"] },
    send_email: [{ name: "EMAIL", allowed_sender_addresses: ["sender@example.com"] }],
  };
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(secretsFilePath, "{}");
  await writeFile(path.join(directory, "worker.js"), "export class RunnerContainer {}\nexport default { fetch() { return new Response('synthetic'); } };\n");
  return { config, configPath, secretsFilePath };
}
