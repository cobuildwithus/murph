import { createServer as createNetServer } from "node:net";
import { describe, expect, it } from "vitest";
import {
  listMurphDynamicToolNames,
  resolveMurphDynamicTools,
} from "@murphai/assistant-engine/assistant-codex";
import {
  HOSTED_RUNTIME_CODEX_MODEL_PROVIDER_BASE_URL_ENV,
} from "@murphai/assistant-runtime/hosted-runtime-contracts";

import {
  buildAssistantProviderMurphToolCall,
  buildAssistantProviderShellCommandCall,
  buildAssistantProviderVaultCliCall,
  buildHostedLocalDeviceSyncProviderEnvClearances,
  buildHostLoopbackStubBaseUrl,
  expectAdvertisedMurphDynamicTools,
  hostedLocalAssistantProviderLatestUserInputContains,
  HOSTED_LOCAL_DEVICE_SYNC_PROVIDER_CLEARED_ENV_KEYS,
  HOSTED_LOCAL_ASSISTANT_STUB_CLEARED_ENV_KEYS,
  isLocalTemporalTcpPortCandidateUsable,
  mergeRequiredEnvProfile,
  readHostedLocalAssistantProviderToolOutputs,
  reserveLocalTemporalTcpPort,
  resolveHostedAssistantLocalDevEnv,
  scopeHostedLocalAssistantProviderResponse,
  startAssistantProviderStubServer,
  stopHttpStubServer,
  type HostedLocalAssistantProviderStubRequest,
} from "./helpers/hosted-local-e2e-support.js";
import {
  listHostedLocalE2eScenarios,
  resolveHostedLocalE2eScenarios,
} from "@murphai/hosted-local-harness/e2e";

const temporalDevUiPortOffset = 1_000;
const hostedGroupFamilyToolNames = resolveMurphDynamicTools({
  groupAvailable: true,
}).filter((tool) => tool.name.startsWith("group_"))
  .map((tool) => `${tool.namespace}.${tool.name}`);

describe("readHostedLocalAssistantProviderToolOutputs", () => {
  it("does not treat a marker in failed command arguments as successful output", () => {
    const marker = "CANONICAL_AUTOMATION_STATE|expected";
    const outputs = readHostedLocalAssistantProviderToolOutputs({
      body: JSON.stringify({
        input: [
          {
            arguments: JSON.stringify({ cmd: `echo ${marker}` }),
            name: "exec_command",
            type: "function_call",
          },
          {
            output: "Process exited with code 1",
            type: "function_call_output",
          },
          {
            output: [{ text: "durable-success", type: "input_text" }],
            type: "custom_tool_call_output",
          },
        ],
      }),
      method: "POST",
      url: "/v1/responses",
    });

    expect(outputs).toEqual(["Process exited with code 1", "durable-success"]);
    expect(outputs.join("\n")).not.toContain(marker);
  });
});

describe("hostedLocalAssistantProviderLatestUserInputContains", () => {
  const marker = "synthetic-current-automation-instruction";

  it.each([
    {
      input: [
        { content: marker, role: "user" },
        { content: "a later unrelated instruction", role: "user" },
      ],
      label: "historical user content",
      matches: false,
    },
    {
      input: [
        { content: "unrelated current instruction", role: "user" },
        {
          arguments: JSON.stringify({ instruction: marker }),
          name: "synthetic_tool",
          type: "function_call",
        },
        { input: marker, name: "synthetic_tool", type: "custom_tool_call" },
      ],
      label: "tool-call arguments",
      matches: false,
    },
    {
      input: [{ content: marker, role: "user" }],
      label: "current user text",
      matches: true,
    },
    {
      input: [{ content: [{ text: marker, type: "input_text" }], role: "user" }],
      label: "current user input-text content",
      matches: true,
    },
  ])("classifies $label", ({ input, matches }) => {
    expect(hostedLocalAssistantProviderLatestUserInputContains({
      body: JSON.stringify({ input }),
      method: "POST",
      url: "/v1/responses",
    }, marker)).toBe(matches);
  });

  it("rejects malformed request JSON", () => {
    expect(hostedLocalAssistantProviderLatestUserInputContains({
      body: "not-json",
      method: "POST",
      url: "/v1/responses",
    }, marker)).toBe(false);
  });
});

describe("mergeRequiredEnvProfile", () => {
  it("preserves the default hosted runner profiles when adding a required channel profile", () => {
    expect(mergeRequiredEnvProfile(undefined, "linq")).toBe("assistant,linq");
  });

  it("adds the required profile without duplicating existing entries", () => {
    expect(mergeRequiredEnvProfile("assistant,linq", "linq")).toBe("assistant,linq");
  });

  it("keeps the assistant profile when local dev supplies non-assistant defaults", () => {
    expect(
      mergeRequiredEnvProfile("device-sync,hosted-email,linq,mapbox,telegram", "linq"),
    ).toBe("assistant,device-sync,hosted-email,linq,mapbox,telegram");
  });
});

describe("reserveLocalTemporalTcpPort", () => {
  it("reserves a frontend port with an available Temporal UI companion port", async () => {
    const port = await reserveLocalTemporalTcpPort();

    expect(port).toBeGreaterThanOrEqual(10_000);
    expect(port).toBeLessThanOrEqual(65_535 - temporalDevUiPortOffset);
    await expect(canBindLocalTcpPort(port)).resolves.toBe(true);
    await expect(canBindLocalTcpPort(port + temporalDevUiPortOffset)).resolves.toBe(true);
  });

  it("rejects candidates that collide with planned scenario ports", () => {
    expect(isLocalTemporalTcpPortCandidateUsable({
      excludedPorts: [40_000],
      port: 40_000,
    })).toBe(false);
    expect(isLocalTemporalTcpPortCandidateUsable({
      excludedPorts: [41_000],
      port: 40_000,
    })).toBe(false);
    expect(isLocalTemporalTcpPortCandidateUsable({
      excludedPorts: [42_000],
      port: 40_000,
    })).toBe(true);
  });
});

describe("startAssistantProviderStubServer", () => {
  it("streams Responses API fixtures for real Codex app-server recorder mode", async () => {
    const requests: HostedLocalAssistantProviderStubRequest[] = [];
    const server = await startAssistantProviderStubServer({
      onRequest: (request) => {
        requests.push(request);
      },
      responseState: {
        queuedResponses: ["streamed recorder reply"],
      },
    });

    try {
      const response = await fetch(
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`,
        {
          body: JSON.stringify({
            client_metadata: {
              "x-codex-turn-metadata": JSON.stringify({
                request_kind: "turn",
                private_fixture_marker: "metadata-must-not-be-copied",
              }),
            },
            input: [],
            model: "gpt-6.2-sol",
            stream: true,
          }),
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-codex-turn-metadata": JSON.stringify({ request_kind: "memory" }),
          },
          method: "POST",
        },
      );
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      expect(body).toContain("response.completed");
      expect(body).toContain("streamed recorder reply");
      expect(requests).toHaveLength(1);
      expect(Number.isSafeInteger(requests[0]?.observedAtEpochMs)).toBe(true);
      expect(JSON.parse(requests[0]!.body)).toMatchObject({
        stream: true,
      });
      const { body: recordedBody, ...diagnostics } = requests[0]!;
      expect(recordedBody).toContain("metadata-must-not-be-copied");
      expect(diagnostics).toEqual({
        fixtureMatch: "unscoped",
        method: "POST",
        observedAtEpochMs: expect.any(Number),
        queuedResponseCount: 1,
        requestKind: "turn",
        responseStatus: 200,
        url: "/v1/responses",
      });
      expect(JSON.stringify(diagnostics)).not.toContain("metadata-must-not-be-copied");
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("starts held Responses API streams before releasing their content", async () => {
    const requests: HostedLocalAssistantProviderStubRequest[] = [];
    let release = (): void => {};
    let markStarted = (): void => {};
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const server = await startAssistantProviderStubServer({
      onRequest: (request) => {
        requests.push(request);
      },
      responseState: {
        queuedResponses: [{
          beforeResponse: () => releasePromise,
          onResponseStarted: markStarted,
          text: "held streamed reply",
        }],
      },
    });

    try {
      const responsePromise = fetch(
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`,
        {
          body: JSON.stringify({
            input: [],
            model: "gpt-6.2-sol",
            stream: true,
          }),
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
        },
      );

      await started;
      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        fixtureMatch: "unscoped",
        queuedResponseCount: 1,
        requestKind: "unknown",
        responseStatus: null,
      });
      release();
      const body = await response.text();
      expect(body).toContain("response.created");
      expect(body).toContain("response.completed");
      expect(body).toContain("held streamed reply");
      expect(requests[0]?.responseStatus).toBe(200);
    } finally {
      release();
      await stopHttpStubServer(server);
    }
  });

  it.each([
    { label: "prewarm", metadata: JSON.stringify({ request_kind: "prewarm" }), requestKind: "prewarm" },
    { label: "memory", metadata: JSON.stringify({ request_kind: "memory" }), requestKind: "memory" },
    { label: "unsupported", metadata: JSON.stringify({ request_kind: "unexpected-kind" }), requestKind: "unknown" },
    { label: "malformed JSON", metadata: "not-json", requestKind: "unknown" },
    { label: "unserialized object", metadata: { request_kind: "turn" }, requestKind: "unknown" },
    { label: "serialized null", metadata: "null", requestKind: "unknown" },
  ])("records only the bounded request kind for $label metadata", async ({ metadata, requestKind }) => {
    const requests: HostedLocalAssistantProviderStubRequest[] = [];
    const server = await startAssistantProviderStubServer({
      onRequest: (request) => {
        requests.push(request);
      },
      responseState: { queuedResponses: ["metadata test reply"] },
    });

    try {
      const response = await fetch(
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`,
        {
          body: JSON.stringify({
            client_metadata: { "x-codex-turn-metadata": metadata },
            input: [],
            model: "gpt-6.2-sol",
          }),
          headers: { "content-type": "application/json; charset=utf-8" },
          method: "POST",
        },
      );
      await response.text();

      expect(response.status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        fixtureMatch: "unscoped",
        queuedResponseCount: 1,
        requestKind,
        responseStatus: 200,
      });
      expect(requests[0]).not.toHaveProperty("client_metadata");
      expect(requests[0]).not.toHaveProperty("x-codex-turn-metadata");
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it.each([
    {
      input: [{ type: "context_compaction" }],
      metadataInHeader: false,
      outputType: "context_compaction",
      url: "/v1/responses",
    },
    {
      input: [],
      metadataInHeader: true,
      outputType: "compaction_summary",
      url: "/v1/responses/compact",
    },
  ])("records compaction without consuming queued replies on $url", async ({ input, metadataInHeader, outputType, url }) => {
    const requests: HostedLocalAssistantProviderStubRequest[] = [];
    const responseState = {
      queuedResponses: [{ matchInputContains: "target message", response: "target reply" }],
    };
    const server = await startAssistantProviderStubServer({
      onRequest: (request) => {
        requests.push(request);
      },
      responseState,
    });

    try {
      const response = await fetch(
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}${url}`,
        {
          body: JSON.stringify({
            ...(metadataInHeader ? {} : {
              client_metadata: {
                "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }),
              },
            }),
            input,
            model: "gpt-6.2-sol",
          }),
          headers: {
            "content-type": "application/json; charset=utf-8",
            ...(metadataInHeader ? {
              "x-codex-turn-metadata": JSON.stringify({
                request_kind: "compaction",
                private_fixture_marker: "header-metadata-must-not-be-copied",
              }),
            } : {}),
          },
          method: "POST",
        },
      );
      await expect(response.json()).resolves.toMatchObject({
        output: [{ type: outputType }],
      });

      expect(response.status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        fixtureMatch: "compaction",
        queuedResponseCount: 1,
        requestKind: "compaction",
        responseStatus: 200,
        url,
      });
      expect(responseState.queuedResponses).toHaveLength(1);
      expect(JSON.stringify(requests[0])).not.toContain("header-metadata-must-not-be-copied");
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("records model discovery without consuming a response fixture", async () => {
    const requests: HostedLocalAssistantProviderStubRequest[] = [];
    const responseState = { queuedResponses: ["reserved reply"] };
    const server = await startAssistantProviderStubServer({
      onRequest: (request) => {
        requests.push(request);
      },
      responseState,
    });

    try {
      const response = await fetch(
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/models`,
      );
      await response.text();

      expect(response.status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        fixtureMatch: "not_applicable",
        queuedResponseCount: 1,
        requestKind: "unknown",
        responseStatus: 200,
      });
      expect(responseState.queuedResponses).toHaveLength(1);
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("holds a tool-call response until the scenario releases its state barrier", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const requests: Array<{ url: string; body: string }> = [];
    const server = await startAssistantProviderStubServer({
      onRequest: request => { requests.push(request); },
      responseState: { queuedResponses: [{
        ...buildAssistantProviderShellCommandCall("echo barrier-released"),
        beforeResponse: async () => { entered(); await gate; },
      }] },
    });
    try {
      let returned = false;
      const response = fetch(`${buildHostLoopbackStubBaseUrl(server, "tool barrier")}/v1/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: [], model: "gpt-6.2-sol", stream: true }),
      }).then(value => { returned = true; return value; });
      await started;
      expect(requests).toHaveLength(1);
      expect(returned).toBe(false);
      release();
      const body = await (await response).text();
      expect(body).toContain('"type":"function_call"');
      expect(body).toContain("barrier-released");
      expect(body).toContain("response.completed");
    } finally {
      release();
      await stopHttpStubServer(server);
    }
  });

  it("starts a tool-call stream while holding its content and serves a concurrent correction", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const requests: HostedLocalAssistantProviderStubRequest[] = [];
    const server = await startAssistantProviderStubServer({
      onRequest: (request) => { requests.push(request); },
      responseState: { queuedResponses: [
        {
          ...buildAssistantProviderShellCommandCall("echo barrier-released"),
          beforeStreamContent: () => gate,
        },
        "corrected response",
      ] },
    });
    const controller = new AbortController();
    const url = `${buildHostLoopbackStubBaseUrl(server, "streamed tool barrier")}/v1/responses`;
    const init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: [], model: "gpt-6.2-sol", stream: true }),
    };
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      const opening = new TextDecoder().decode(first.value);
      expect(first.done).toBe(false);
      expect(opening).toContain("response.created");
      expect(opening).not.toContain("function_call");
      expect(opening).not.toContain("barrier-released");

      const correction = await fetch(url, init);
      expect(await correction.text()).toContain("corrected response");
      expect(requests).toHaveLength(2);
      release();
      let remainder = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        remainder += new TextDecoder().decode(chunk.value);
      }
      expect(remainder).toContain('"type":"function_call"');
      expect(remainder).toContain("barrier-released");
      expect(remainder).toContain("response.completed");
    } finally {
      release();
      controller.abort();
      await stopHttpStubServer(server);
    }
  });

  it("streams a scripted function_call item for tool-call turns", async () => {
    const server = await startAssistantProviderStubServer({
      responseState: {
        queuedResponses: [
          buildAssistantProviderVaultCliCall(["automation", "save", "Title with 'quote'"]),
          "follow-up text reply",
        ],
      },
    });

    try {
      const baseUrl =
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`;
      const toolCallResponse = await fetch(baseUrl, {
        body: JSON.stringify({
          input: [],
          model: "gpt-6.2-sol",
          stream: true,
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });
      const toolCallBody = await toolCallResponse.text();

      expect(toolCallResponse.status).toBe(200);
      expect(toolCallBody).toContain("response.completed");
      expect(toolCallBody).toContain('"type":"function_call"');
      expect(toolCallBody).toContain("exec_command");
      expect(toolCallBody).toContain("vault-cli");
      expect(toolCallBody).toContain("automation");

      const followupResponse = await fetch(baseUrl, {
        body: JSON.stringify({
          input: [],
          model: "gpt-6.2-sol",
          stream: true,
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });
      const followupBody = await followupResponse.text();

      expect(followupResponse.status).toBe(200);
      expect(followupBody).toContain("follow-up text reply");
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("streams a scripted custom_tool_call item for Terra dynamic tools", async () => {
    const server = await startAssistantProviderStubServer({
      responseState: {
        queuedResponses: [
          buildAssistantProviderMurphToolCall("automation", {
            action: "save",
            title: "Morning reminder",
          }),
        ],
      },
    });

    try {
      const response = await fetch(
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`,
        {
          body: JSON.stringify({
            input: [],
            model: "gpt-6.2-sol",
            stream: true,
          }),
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
        },
      );
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(body).toContain("response.completed");
      expect(body).toContain('"type":"custom_tool_call"');
      expect(body).toContain('"name":"exec"');
      expect(body).toContain("yield_time_ms");
      expect(body).toContain("30000");
      expect(body).toContain("tools.murph__automation");
      expect(body).toContain("Morning reminder");
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("does not pop scoped Responses API fixtures for unmatched fallback requests", async () => {
    const requests: HostedLocalAssistantProviderStubRequest[] = [];
    const responseState = {
      queuedResponses: [
        {
          matchInputContains: "target message",
          response: "target reply",
        },
      ],
    };
    const server = await startAssistantProviderStubServer({
      fallbackResponseText: "fallback reply",
      onRequest: (request) => {
        requests.push(request);
      },
      responseState,
    });

    try {
      const baseUrl =
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`;
      const backgroundResponse = await fetch(baseUrl, {
        body: JSON.stringify({
          input: [{ content: "background wake", role: "user" }],
          model: "gpt-6.2-sol",
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });
      const backgroundBody = await backgroundResponse.text();

      expect(backgroundResponse.status).toBe(200);
      expect(backgroundBody).toContain("fallback reply");
      expect(responseState.queuedResponses).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        fixtureMatch: "none",
        queuedResponseCount: 1,
        requestKind: "unknown",
        responseStatus: 200,
      });

      const targetResponse = await fetch(baseUrl, {
        body: JSON.stringify({
          input: [{ content: "please handle this target message", role: "user" }],
          model: "gpt-6.2-sol",
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });
      const targetBody = await targetResponse.text();

      expect(targetResponse.status).toBe(200);
      expect(targetBody).toContain("target reply");
      expect(responseState.queuedResponses).toHaveLength(0);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toMatchObject({
        fixtureMatch: "scoped",
        queuedResponseCount: 1,
        requestKind: "unknown",
        responseStatus: 200,
      });
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("records every repeated unmatched request as 500 without consuming scoped fixtures", async () => {
    const requests: HostedLocalAssistantProviderStubRequest[] = [];
    const responseState = {
      queuedResponses: [
        {
          matchInputContains: "target message",
          response: "target reply",
        },
      ],
    };
    const server = await startAssistantProviderStubServer({
      onRequest: (request) => {
        requests.push(request);
      },
      responseState,
    });

    try {
      const body = JSON.stringify({
        input: [{ content: "background wake", role: "user" }],
        model: "gpt-6.2-sol",
      });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await fetch(
          `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`,
          {
            body,
            headers: {
              "content-type": "application/json; charset=utf-8",
            },
            method: "POST",
          },
        );

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toMatchObject({
          error: "Assistant provider stub received a responses request without a queued response.",
        });
        expect(responseState.queuedResponses).toHaveLength(1);
        expect(requests).toHaveLength(attempt + 1);
        expect(requests[attempt]).toMatchObject({
          body,
          fixtureMatch: "none",
          queuedResponseCount: 1,
          requestKind: "unknown",
          responseStatus: 500,
        });
      }
      expect(requests[0]).not.toBe(requests[1]);
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("uses the newest matcher-signature group when one request matches multiple queued inputs", async () => {
    const responseState = {
      queuedResponses: [
        {
          matchInputContains: "U can call me Rocket Man",
          response: "nickname reply",
        },
        {
          matchInputContains: "I want to build more strength",
          response: "grouped reply",
        },
      ],
    };
    const server = await startAssistantProviderStubServer({ responseState });

    try {
      const response = await fetch(
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`,
        {
          body: JSON.stringify({
            input: [
              {
                content: [
                  "Input 1/2:",
                  "U can call me Rocket Man",
                  "Input 2/2:",
                  "I want to build more strength",
                ].join("\n"),
                role: "user",
              },
            ],
            model: "gpt-6.2-sol",
          }),
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
        },
      );
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(body).toContain("grouped reply");
      expect(body).not.toContain("nickname reply");
      expect(responseState.queuedResponses).toHaveLength(1);
      expect(responseState.queuedResponses[0]).toMatchObject({
        response: "nickname reply",
      });
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("pops scoped fixture sequences with the same matcher in FIFO order", async () => {
    const triggerText = "Can you send me the setup image?";
    const responseState = {
      queuedResponses: [
        scopeHostedLocalAssistantProviderResponse(
          buildAssistantProviderVaultCliCall(["automation", "save", "image setup"]),
          { matchInputContains: triggerText },
        ),
        {
          matchInputContains: triggerText,
          response: "same matcher follow-up reply",
        },
      ],
    };
    const server = await startAssistantProviderStubServer({ responseState });

    try {
      const baseUrl =
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`;
      const toolCallResponse = await fetch(baseUrl, {
        body: JSON.stringify({
          input: [{ content: triggerText, role: "user" }],
          model: "gpt-6.2-sol",
          stream: true,
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });
      const toolCallBody = await toolCallResponse.text();

      expect(toolCallResponse.status).toBe(200);
      expect(toolCallBody).toContain('"type":"function_call"');
      expect(toolCallBody).toContain("vault-cli");
      expect(toolCallBody).not.toContain("same matcher follow-up reply");

      const followupResponse = await fetch(baseUrl, {
        body: JSON.stringify({
          input: [
            {
              content: [
                triggerText,
                "Previous tool result: saved the requested setup image.",
              ].join("\n"),
              role: "user",
            },
          ],
          model: "gpt-6.2-sol",
          stream: true,
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });
      const followupBody = await followupResponse.text();

      expect(followupResponse.status).toBe(200);
      expect(followupBody).toContain("same matcher follow-up reply");
      expect(followupBody).not.toContain('"type":"function_call"');
      expect(responseState.queuedResponses).toHaveLength(0);
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("uses the only matching scoped fixture when newer scoped fixtures do not match", async () => {
    const responseState = {
      queuedResponses: [
        {
          matchInputContains: "target message",
          response: "target reply",
        },
        {
          matchInputContains: "unrelated later message",
          response: "unrelated reply",
        },
      ],
    };
    const server = await startAssistantProviderStubServer({ responseState });

    try {
      const response = await fetch(
        `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`,
        {
          body: JSON.stringify({
            input: [{ content: "please handle this target message", role: "user" }],
            model: "gpt-6.2-sol",
          }),
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
        },
      );
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(body).toContain("target reply");
      expect(body).not.toContain("unrelated reply");
      expect(responseState.queuedResponses).toHaveLength(1);
      expect(responseState.queuedResponses[0]).toMatchObject({
        response: "unrelated reply",
      });
    } finally {
      await stopHttpStubServer(server);
    }
  });

  it("caps recorded Responses API request bodies in diagnostic recorder mode", async () => {
    const requests: Array<{ body: string; method: string; url: string }> = [];
    const server = await startAssistantProviderStubServer({
      maxResponsesApiRequestBodies: 1,
      onRequest: (request) => {
        requests.push(request);
      },
      responseState: {
        queuedResponses: ["first reply", "second reply"],
      },
    });

    try {
      const baseUrl = `${buildHostLoopbackStubBaseUrl(server, "assistant provider test")}/v1/responses`;
      const firstResponse = await fetch(baseUrl, {
        body: JSON.stringify({
          input: [],
          model: "gpt-6.2-sol",
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });
      const secondResponse = await fetch(baseUrl, {
        body: JSON.stringify({
          input: [],
          model: "gpt-6.2-sol",
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(firstResponse.status).toBe(200);
      expect(secondResponse.status).toBe(429);
      expect(requests).toHaveLength(1);
    } finally {
      await stopHttpStubServer(server);
    }
  });
});

describe("expectAdvertisedMurphDynamicTools", () => {
  it("expects gated tools only when the scenario enables them", () => {
    const allToolNames = listMurphDynamicToolNames();
    const ordinaryToolNames = allToolNames.filter((name) => name !== "murph.game_lore" && name !== "murph.journal_source_read");
    const baseToolNames = allToolNames.filter((name) =>
      name !== "murph.analyze_video"
      && name !== "murph.create_calendar_link"
      && !name.startsWith("murph.computer_")
      && !name.startsWith("murph.connected_apps_")
      && name !== "murph.journal_source_read"
      && !hostedGroupFamilyToolNames.includes(name)
      && name !== "murph.group_room_model"
      && name !== "murph.leave_group"
      && name !== "murph.read_game"
      && name !== "murph.update_game"
      && name !== "murph.my_game_reminders"
      && name !== "murph.my_game_not_for_me"
      && name !== "murph.game_lore"
      && name !== "murph.game_photo"
      && name !== "murph.imessage_contact"
      && name !== "murph.usage_diagnostics"
      && name !== "murph.react_to_message"
      && name !== "murph.select_reply_target"
      && name !== "murph.create_phone_call"
      && name !== "murph.get_sender_contact"
      && name !== "murph.pending_vault_files"
      && name !== "murph.resolve_physical_note"
      && name !== "murph.send_physical_note"
      && name !== "murph.send_vault_file"
      && name !== "murph.materialize_vault_media"
      && name !== "murph.ask_grok"
      && name !== "murph.attach_response_card"
      && name !== "murph.attach_sleep_card"
      && name !== "murph.attach_exercise_routine_card"
      && name !== "murph.attach_telegram_rich_content"
    );
    const baseToolNamesWithoutProgress = baseToolNames.filter((name) =>
      name !== "murph.send_progress_update"
    );
    const allToolsAvailable = {
      analyzeVideoAvailable: true,
      askGrokAvailable: true,
      calendarLinkAvailable: true,
      connectedAppsAvailable: true,
      computerToolsAvailable: true,
      telegramPresentationResponseCardAvailable: true,
      groupAvailable: true,
      gameReadAvailable: true,
      gamesAvailable: true,
      gamePhotosAvailable: true,
      myGameRemindersAvailable: true,
      groupRoomModelAvailable: true,
      leaveGroupAvailable: true,
      imessageContactAvailable: true,
      messageTargetingAvailable: true,
      pendingVaultFilesAvailable: true,
      phoneCallsAvailable: true,
      senderContactAvailable: true,
      physicalNoteRecoveryAvailable: true,
      physicalNotesAvailable: true,
      progressUpdatesAvailable: true,
      responseCardAvailable: true,
      vaultFileSendAvailable: true,
      usageDiagnosticsAvailable: true,
    } as const;
    expect(allToolNames).toContain("murph.analyze_video");
    expect(allToolNames).toContain("murph.react_to_message");
    expect(allToolNames).toContain("murph.select_reply_target");
    expect(allToolNames).toContain("murph.computer_open");
    expect(allToolNames).toContain("murph.connected_apps_manage");
    expect(allToolNames).toContain("murph.create_phone_call");
    expect(allToolNames).toContain("murph.get_sender_contact");
    expect(allToolNames).toContain("murph.create_calendar_link");
    expect(hostedGroupFamilyToolNames).toHaveLength(6);
    expect(allToolNames)
      .toEqual(expect.arrayContaining(hostedGroupFamilyToolNames));
    expect(allToolNames).toContain("murph.group_room_model");
    expect(allToolNames).toContain("murph.leave_group");
    expect(allToolNames).toContain("murph.read_game");
    expect(allToolNames).toContain("murph.update_game");
    expect(allToolNames).toContain("murph.game_lore");
    expect(allToolNames).toContain("murph.game_photo");
    expect(allToolNames).toContain("murph.imessage_contact");
    expect(allToolNames).toContain("murph.usage_diagnostics");
    expect(allToolNames).toContain("murph.resolve_physical_note");
    expect(allToolNames).toContain("murph.send_physical_note");
    expect(allToolNames).toContain("murph.send_progress_update");
    expect(allToolNames).toContain("murph.ask_grok");
    expect(allToolNames).toContain("murph.attach_response_card");
    expect(allToolNames).toContain("murph.attach_sleep_card");
    expect(allToolNames).toContain("murph.attach_exercise_routine_card");
    expect(allToolNames).toContain("murph.attach_telegram_rich_content");

    expectAdvertisedMurphDynamicTools([
      buildResponsesRequest(baseToolNames),
    ]);
    expect(() => expectAdvertisedMurphDynamicTools([
      buildResponsesRequest([...baseToolNames, "murph.usage_diagnostics"]),
    ])).toThrow();
    // Responses Lite models (e.g. gpt-6.2-sol) relocate the structured
    // namespace into an additional_tools input item; it must still be read.
    expectAdvertisedMurphDynamicTools([
      buildResponsesRequest(baseToolNames, "additional-tools"),
    ]);
    const codeModeRequest = buildResponsesRequest(baseToolNames, "code-mode");
    expectAdvertisedMurphDynamicTools([codeModeRequest]);
    expect(() => expectAdvertisedMurphDynamicTools([
      buildResponsesRequest(baseToolNamesWithoutProgress, "code-mode"),
    ])).toThrow();
    expect(() => expectAdvertisedMurphDynamicTools([{
      ...codeModeRequest,
      body: codeModeRequest.body.replace("ALL_TOOLS", "murph__family_plan\\nALL_TOOLS"),
    }])).toThrow();
    expect(() => expectAdvertisedMurphDynamicTools([{
      ...codeModeRequest,
      body: codeModeRequest.body.replace("ALL_TOOLS", ""),
    }])).toThrow();
    // Codex 0.147 wraps the code-mode exec tool in the default functions
    // namespace inside additional_tools.
    expectAdvertisedMurphDynamicTools([
      buildResponsesRequest(baseToolNames, "code-mode-namespaced"),
    ]);
    expectAdvertisedMurphDynamicTools(
      [buildResponsesRequest([...baseToolNames, "murph.analyze_video"])],
      {
        analyzeVideoAvailable: true,
      },
    );
    expectAdvertisedMurphDynamicTools(
      [buildResponsesRequest([...baseToolNames, "murph.pending_vault_files"])],
      {
        pendingVaultFilesAvailable: true,
      },
    );
    expectAdvertisedMurphDynamicTools(
      [buildResponsesRequest([...baseToolNames, "murph.send_vault_file", "murph.materialize_vault_media"])],
      {
        vaultFileSendAvailable: true,
      },
    );
    expectAdvertisedMurphDynamicTools(
      [buildResponsesRequest(baseToolNamesWithoutProgress)],
      {
        progressUpdatesAvailable: false,
      },
    );

    expectAdvertisedMurphDynamicTools(
      [buildResponsesRequest(ordinaryToolNames)],
      allToolsAvailable,
    );
    expectAdvertisedMurphDynamicTools(
      [buildResponsesRequest(ordinaryToolNames, "code-mode")],
      allToolsAvailable,
    );
    expectAdvertisedMurphDynamicTools(
      [buildResponsesRequest(ordinaryToolNames, "code-mode-namespaced")],
      allToolsAvailable,
    );
  });
});

describe("buildAssistantProviderMurphToolCall", () => {
  it("scripts Terra dynamic tools through canonical Codex code mode", () => {
    const response = buildAssistantProviderMurphToolCall("automation", {
      action: "save",
      title: "Morning reminder",
    });

    expect(response).toMatchObject({
      customToolCall: {
        name: "exec",
      },
    });
    expect(JSON.stringify(response)).toContain("tools.murph__automation");
    expect(JSON.stringify(response)).toContain("Morning reminder");
  });
});

describe("resolveHostedAssistantLocalDevEnv", () => {
  it("seeds Codex OpenAI config in local stub mode", () => {
    const env = resolveHostedAssistantLocalDevEnv(
      {
        HOSTED_ASSISTANT_BASE_URL: "https://legacy-provider.example.test/v1",
        OPENAI_API_KEY: "live-openai-key",
      },
      "stub",
      "http://127.0.0.1:1234/v1",
      "Hosted local test",
    );

    expect(env).toMatchObject({
      HOSTED_ASSISTANT_MODEL: "gpt-6.2-sol",
      HOSTED_ASSISTANT_PROVIDER: "openai",
      HOSTED_ASSISTANT_REASONING_EFFORT: "low",
      [HOSTED_RUNTIME_CODEX_MODEL_PROVIDER_BASE_URL_ENV]: "http://127.0.0.1:1234/v1",
      NODE_ENV: "test",
      OPENAI_API_KEY: "stub-local-openai-key",
    });
    expect(env.HOSTED_ASSISTANT_API_KEY_ENV).toBeUndefined();
    expect(env.HOSTED_ASSISTANT_BASE_URL).toBeUndefined();
    expect(env.HOSTED_ASSISTANT_PROVIDER_NAME).toBeUndefined();
  });

  it("clears direct provider keys from local stub mode", () => {
    const source = Object.fromEntries(
      HOSTED_LOCAL_ASSISTANT_STUB_CLEARED_ENV_KEYS.map((key) => [key, `${key}-value`]),
    );
    const env = resolveHostedAssistantLocalDevEnv(
      source,
      "stub",
      "http://127.0.0.1:1234/v1",
      "Hosted local test",
    );

    for (const key of HOSTED_LOCAL_ASSISTANT_STUB_CLEARED_ENV_KEYS) {
      expect(env[key]).toBeUndefined();
    }
    expect(env.OPENAI_API_KEY).toBe("stub-local-openai-key");
  });

  it("clears device-sync provider env that would otherwise leak into scenarios", () => {
    const env = buildHostedLocalDeviceSyncProviderEnvClearances();

    expect(HOSTED_LOCAL_DEVICE_SYNC_PROVIDER_CLEARED_ENV_KEYS).toEqual(
      expect.arrayContaining(["JUNCTION_API_KEY", "JUNCTION_ENV", "JUNCTION_WEBHOOK_SECRET"]),
    );
    for (const key of HOSTED_LOCAL_DEVICE_SYNC_PROVIDER_CLEARED_ENV_KEYS) {
      expect(env[key]).toBe("");
    }
  });

  it("fails closed in live mode without explicit hosted assistant provider and model", () => {
    expect(() =>
      resolveHostedAssistantLocalDevEnv(
        {},
        "live",
        null,
        "Hosted local test",
      )
    ).toThrow(
      "Hosted local test requires explicit hosted assistant config in live mode.",
    );
  });

  it("passes through live mode when explicit hosted assistant config is supplied", () => {
    expect(
      resolveHostedAssistantLocalDevEnv(
        {
          HOSTED_ASSISTANT_MODEL: "gpt-6.2-sol",
          HOSTED_ASSISTANT_PROVIDER: "openai",
          [HOSTED_RUNTIME_CODEX_MODEL_PROVIDER_BASE_URL_ENV]:
            "http://127.0.0.1:4567/v1",
        },
        "live",
        "http://127.0.0.1:1234/v1",
        "Hosted local test",
      ),
    ).toEqual({});
  });
});

describe("hosted local e2e scenario registration", () => {
  it("keeps heavy hosted-local scenarios manual-only while preserving the direct-R2 invariant in all", () => {
    const allScenarios = resolveHostedLocalE2eScenarios("all");
    const coldStartBenchmark = listHostedLocalE2eScenarios().find((scenario) => scenario.name === "cold-start-benchmark");
    const containerContinuity = listHostedLocalE2eScenarios().find((scenario) => scenario.name === "container-continuity");
    const codexContainerContinuity = listHostedLocalE2eScenarios().find((scenario) => scenario.name === "codex-container-continuity");
    const directR2PresignedPut = listHostedLocalE2eScenarios().find((scenario) => scenario.name === "direct-r2-presigned-put");
    const linqLostActiveOperation = listHostedLocalE2eScenarios().find((scenario) => scenario.name === "linq-lost-active-operation");
    const linqGroupIosAppDownload = listHostedLocalE2eScenarios().find((scenario) => scenario.name === "linq-group-ios-app-download");
    const personalizedNextTrials = listHostedLocalE2eScenarios().find((scenario) => scenario.name === "personalized-next-trials");
    const vaultPersistence = listHostedLocalE2eScenarios().find((scenario) => scenario.name === "vault-persistence");

    expect(containerContinuity).toMatchObject({
      file: "apps/cloudflare/test/hosted-local-container-continuity-e2e.test.ts",
      manualOnly: true,
      name: "container-continuity",
    });
    expect(coldStartBenchmark).toMatchObject({
      file: "apps/cloudflare/test/hosted-local-cold-start-benchmark-e2e.test.ts",
      manualOnly: true,
      name: "cold-start-benchmark",
    });
    expect(codexContainerContinuity).toMatchObject({
      file: "apps/cloudflare/test/hosted-local-codex-container-continuity-e2e.test.ts",
      manualOnly: true,
      name: "codex-container-continuity",
    });
    expect(directR2PresignedPut).toMatchObject({
      file: "apps/cloudflare/test/hosted-local-direct-r2-presigned-put-e2e.test.ts",
      name: "direct-r2-presigned-put",
    });
    expect(linqLostActiveOperation).toMatchObject({
      file: "apps/cloudflare/test/hosted-local-linq-lost-active-operation-e2e.test.ts",
      manualOnly: true,
      name: "linq-lost-active-operation",
    });
    expect(linqGroupIosAppDownload).toMatchObject({
      file: "apps/cloudflare/test/hosted-local-linq-group-ios-app-download-e2e.test.ts",
      manualOnly: true,
      name: "linq-group-ios-app-download",
    });
    expect(personalizedNextTrials).toMatchObject({
      dedicatedVitestProcess: true,
      file: "apps/cloudflare/test/hosted-local-personalized-next-trials-e2e.test.ts",
      manualOnly: true,
      name: "personalized-next-trials",
      testControls: true,
    });
    expect(vaultPersistence).toMatchObject({
      file: "apps/cloudflare/test/hosted-local-vault-persistence-e2e.test.ts",
      manualOnly: true,
      name: "vault-persistence",
    });
    expect(allScenarios.map((scenario) => scenario.name)).not.toContain("container-continuity");
    expect(allScenarios.map((scenario) => scenario.name)).not.toContain("cold-start-benchmark");
    expect(allScenarios.map((scenario) => scenario.name)).not.toContain("codex-container-continuity");
    expect(allScenarios.map((scenario) => scenario.name)).toContain("direct-r2-presigned-put");
    expect(allScenarios.map((scenario) => scenario.name)).not.toContain("linq-lost-active-operation");
    expect(allScenarios.map((scenario) => scenario.name)).not.toContain("linq-group-ios-app-download");
    expect(allScenarios.map((scenario) => scenario.name)).not.toContain("personalized-next-trials");
    expect(allScenarios.map((scenario) => scenario.name)).not.toContain("vault-persistence");
    expect(resolveHostedLocalE2eScenarios("container-continuity")).toEqual([expect.objectContaining({
      file: "apps/cloudflare/test/hosted-local-container-continuity-e2e.test.ts",
      manualOnly: true,
      name: "container-continuity",
    })]);
    expect(resolveHostedLocalE2eScenarios("cold-start-benchmark")).toEqual([expect.objectContaining({
      file: "apps/cloudflare/test/hosted-local-cold-start-benchmark-e2e.test.ts",
      manualOnly: true,
      name: "cold-start-benchmark",
    })]);
    expect(resolveHostedLocalE2eScenarios("codex-container-continuity")).toEqual([expect.objectContaining({
      file: "apps/cloudflare/test/hosted-local-codex-container-continuity-e2e.test.ts",
      manualOnly: true,
      name: "codex-container-continuity",
    })]);
    expect(resolveHostedLocalE2eScenarios("direct-r2-presigned-put")).toEqual([expect.objectContaining({
      file: "apps/cloudflare/test/hosted-local-direct-r2-presigned-put-e2e.test.ts",
      name: "direct-r2-presigned-put",
    })]);
    expect(resolveHostedLocalE2eScenarios("linq-lost-active-operation")).toEqual([expect.objectContaining({
      file: "apps/cloudflare/test/hosted-local-linq-lost-active-operation-e2e.test.ts",
      manualOnly: true,
      name: "linq-lost-active-operation",
    })]);
    expect(resolveHostedLocalE2eScenarios("linq-group-ios-app-download")).toEqual([expect.objectContaining({
      file: "apps/cloudflare/test/hosted-local-linq-group-ios-app-download-e2e.test.ts",
      manualOnly: true,
      name: "linq-group-ios-app-download",
    })]);
    expect(resolveHostedLocalE2eScenarios("personalized-next-trials")).toEqual([expect.objectContaining({
      dedicatedVitestProcess: true,
      file: "apps/cloudflare/test/hosted-local-personalized-next-trials-e2e.test.ts",
      manualOnly: true,
      name: "personalized-next-trials",
      testControls: true,
    })]);
    expect(resolveHostedLocalE2eScenarios("vault-persistence")).toEqual([expect.objectContaining({
      file: "apps/cloudflare/test/hosted-local-vault-persistence-e2e.test.ts",
      manualOnly: true,
      name: "vault-persistence",
    })]);
  });
});

function buildResponsesRequest(
  namespacedToolNames: readonly string[],
  toolLocation:
    | "additional-tools"
    | "code-mode"
    | "code-mode-namespaced"
    | "top-level" = "top-level",
): HostedLocalAssistantProviderStubRequest {
  const tools = [
    {
      name: "murph",
      tools: namespacedToolNames.map((name) => ({
        name: name.replace(/^murph\./u, ""),
      })),
      type: "namespace",
    },
  ];
  const codeModeExecTool = {
    description: namespacedToolNames
      .filter((name) =>
        name !== "murph.automation"
        && name !== "murph.automation_inspect"
        && name !== "murph.assistant_configuration"
        && name !== "murph.assistant_style"
        && name !== "murph.personalization"
        && name !== "murph.device"
        && name !== "murph.labs"
        && name !== "murph.poll"
        && name !== "murph.create_calendar_link"
        && name !== "murph.connected_apps_manage"
        && name !== "murph.computer_act"
        && name !== "murph.computer_os_control"
        && name !== "murph.computer_pause_for_user"
        && name !== "murph.computer_finish_run"
        && name !== "murph.my_game_reminders"
        && name !== "murph.my_game_not_for_me"
        && name !== "murph.attach_response_card"
        && name !== "murph.attach_sleep_card"
        && name !== "murph.attach_exercise_routine_card"
        && name !== "murph.attach_telegram_rich_content"
        && name !== "murph.generate_image"
        && name !== "murph.generate_voice_memo"
        && name !== "murph.generate_song"
        && name !== "murph.analyze_video"
        && name !== "murph.materialize_vault_media"
        && name !== "murph.submit_product_feedback"
        && name !== "murph.usage_diagnostics"
        && name !== "murph.family_plan"
        && name !== "murph.create_phone_call"
        && name !== "murph.get_phone_call_status"
        && name !== "murph.stop_phone_call"
        && name !== "murph.update_game"
        && name !== "murph.leave_group"
        && name !== "murph.pending_vault_files"
        && name !== "murph.get_sender_contact"
        && name !== "murph.send_physical_note"
        && name !== "murph.resolve_physical_note"
        && !hostedGroupFamilyToolNames.includes(name)
      )
      .map((name) => name.replace(/^murph\./u, "murph__"))
      .concat("ALL_TOOLS")
      .join("\n"),
    name: "exec",
    type: "custom",
  };

  return {
    body: JSON.stringify(
      toolLocation === "additional-tools"
        ? {
            input: [
              {
                role: "developer",
                tools,
                type: "additional_tools",
              },
            ],
          }
        : toolLocation === "code-mode"
        ? {
            tools: [codeModeExecTool],
          }
        : toolLocation === "code-mode-namespaced"
        ? {
            input: [
              {
                role: "developer",
                tools: [
                  {
                    name: "functions",
                    tools: [codeModeExecTool],
                    type: "namespace",
                  },
                ],
                type: "additional_tools",
              },
            ],
          }
        : { tools },
    ),
    method: "POST",
    url: "/v1/responses",
  };
}

async function canBindLocalTcpPort(port: number): Promise<boolean> {
  const server = createNetServer();
  return await new Promise<boolean>((resolve) => {
    server.once("error", () => {
      resolve(false);
    });
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => {
        resolve(!error);
      });
    });
  });
}
