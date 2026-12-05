import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { addHostedExecutionRuntimeAuthority, encodeHostedExecutionSignedRequestPayload } from "@murphai/hosted-execution/auth";
import { parseHostedClinicalRecordsFetchDocumentResponse, parseHostedClinicalRecordsFetchPageResponse, parseHostedClinicalRecordsReadRunResponse } from "@murphai/hosted-execution/clinical-records";
import {
  HOSTED_EXECUTION_NONCE_HEADER, HOSTED_EXECUTION_SIGNATURE_HEADER, HOSTED_EXECUTION_SIGNING_KEY_ID_HEADER,
  HOSTED_EXECUTION_TIMESTAMP_HEADER, HOSTED_EXECUTION_USER_ID_HEADER,
} from "@murphai/hosted-execution/contracts";
import { POST as fetchDocument } from "../../app/api/internal/clinical-records/runtime/fetch-document/route";
import { POST as readRun } from "../../app/api/internal/clinical-records/runtime/read-run/route";
import { POST as fetchPage } from "../../app/api/internal/clinical-records/runtime/fetch-page/route";
import { POST as recordOutcome } from "../../app/api/internal/clinical-records/runtime/record-outcome/route";
import type { ClinicalCheckpointInput } from "@murphai/assistant-runtime/clinical-connector-testkit";

export async function createClinicalRuntimeRoutePort(userId: string, authority: {
  attemptId: string; generation: string; workspaceVersion: string;
}, setEnv: (key: string, value: string) => void): Promise<ClinicalCheckpointInput["port"]> {
  const keys = await crypto.subtle.generateKey("ML-DSA-65", true, ["sign", "verify"]);
  if (!("privateKey" in keys)) throw new Error("Expected a key pair.");
  const { privateKey } = keys;
  setEnv("HOSTED_WEB_CALLBACK_SIGNING_KEY_ID", "fixture");
  setEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK", JSON.stringify(await crypto.subtle.exportKey("jwk", keys.publicKey)));
  setEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON", "{}");
  const routes = { "read-run": readRun, "fetch-page": fetchPage, "fetch-document": fetchDocument, "record-outcome": recordOutcome };
  async function post(route: keyof typeof routes, body: unknown): Promise<unknown> {
    const url = new URL(`/api/internal/clinical-records/runtime/${route}`, "https://app.example.test");
    addHostedExecutionRuntimeAuthority(url, authority);
    const payload = JSON.stringify(body);
    const nonce = randomUUID();
    const timestamp = new Date().toISOString();
    const signature = await crypto.subtle.sign("ML-DSA-65", privateKey,
      encodeHostedExecutionSignedRequestPayload({ method: "POST", nonce, path: url.pathname, payload, search: url.search, timestamp, userId }));
    const response = await routes[route](new Request(url, { method: "POST", body: payload, headers: {
      "content-type": "application/json",
      "x-hosted-runtime-attempt-id": authority.attemptId,
      "x-hosted-runtime-lease-generation": authority.generation,
      "x-hosted-runtime-workspace-version": authority.workspaceVersion,
      [HOSTED_EXECUTION_NONCE_HEADER]: nonce,
      [HOSTED_EXECUTION_SIGNATURE_HEADER]: Buffer.from(signature).toString("base64url"),
      [HOSTED_EXECUTION_SIGNING_KEY_ID_HEADER]: "fixture",
      [HOSTED_EXECUTION_TIMESTAMP_HEADER]: timestamp,
      [HOSTED_EXECUTION_USER_ID_HEADER]: userId,
    } }));
    // Plain errors, not Vitest assertions, because the Epic sandbox proof also drives these routes outside Vitest.
    if (response.status !== 200) throw new Error(`Clinical runtime ${route} returned HTTP ${response.status}.`);
    return response.json();
  }
  return {
    readRun: async body => parseHostedClinicalRecordsReadRunResponse(await post("read-run", body)),
    fetchPage: async body => parseHostedClinicalRecordsFetchPageResponse(await post("fetch-page", body)),
    fetchDocument: async body => parseHostedClinicalRecordsFetchDocumentResponse(await post("fetch-document", body)),
    recordOutcome: async body => {
      if (!isDeepStrictEqual(await post("record-outcome", body), { ok: true })) {
        throw new Error("Clinical runtime record-outcome returned an unexpected body.");
      }
    },
  };
}
