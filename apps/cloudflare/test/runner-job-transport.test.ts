import { describe, expect, it } from "vitest";

import {
  parseHostedExecutionRunnerJobInput,
} from "../src/runner-job-transport.ts";

describe("runner job transport", () => {
  it("preserves and validates workspace invocation processing modes", () => {
    const input = {
      kind: "workspace-invocation",
      request: {
        attemptId: "attempt_system_mailbox",
        leaseGeneration: "1",
        processingMode: "system_mailbox",
        userId: "member_123",
        workspaceVersion: "0",
      },
    } as const;

    expect(parseHostedExecutionRunnerJobInput(input).request.processingMode).toBe(
      "system_mailbox",
    );
    expect(() => parseHostedExecutionRunnerJobInput({
      ...input,
      request: {
        ...input.request,
        processingMode: "assistant",
      },
    })).toThrow(
      "Hosted workspace invocation request processingMode is not supported.",
    );
  });

  it("parses, sorts, strips unknown fields on, and validates preloaded customConnections", () => {
    const base = {
      kind: "workspace-invocation",
      request: {
        attemptId: "attempt_custom_connections",
        leaseGeneration: "1",
        userId: "member_123",
        workspaceVersion: "2",
      },
    } as const;
    const notes = { id: "cc_notes", slug: "notes", generation: 2, catalog: "a".repeat(43) };
    const alpha = { id: "cc_alpha", slug: "alpha", generation: 1, catalog: "b".repeat(43) };

    expect(parseHostedExecutionRunnerJobInput(base).customConnections).toBeUndefined();
    expect(parseHostedExecutionRunnerJobInput({
      ...base,
      customConnections: [{ ...notes, extraFutureField: true }, alpha],
    }).customConnections).toEqual([alpha, notes]);
    expect(parseHostedExecutionRunnerJobInput({
      ...base,
      customConnections: [],
    }).customConnections).toEqual([]);
    expect(() => parseHostedExecutionRunnerJobInput({
      ...base,
      customConnections: [notes, { ...alpha, slug: notes.slug }],
    })).toThrow(/unique ids and slugs/u);
    expect(() => parseHostedExecutionRunnerJobInput({
      ...base,
      customConnections: [{ ...notes, generation: 0 }],
    })).toThrow(/positive safe integer/u);
  });
});
