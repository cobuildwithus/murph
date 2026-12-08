import type {
  AssistantModelTarget,
} from '@murphai/operator-config/assistant-backend'
import type { AssistantOperatorDefaults } from '@murphai/operator-config/operator-config'
import type { CodexThreadIdentity } from './codex-thread-route.js'
import {
  compactAssistantProviderConfigInput,
  type AssistantProviderConfigInput,
} from '@murphai/operator-config/assistant/provider-config'
import type {
  AssistantMessageInput,
  ResolvedAssistantSession,
} from './service-contracts.js'
import { resolveAssistantExecutionPlan } from './execution-plan.js'
import {
  resolveAutomationAssistantTargetOverrideForTarget,
} from './automation/target-override.js'

export function resolveAssistantTurnRoute(
  input: AssistantMessageInput,
  defaults: AssistantOperatorDefaults | null,
  resolved: ResolvedAssistantSession,
): CodexThreadIdentity {
  return resolveAssistantExecutionPlan({
    defaults,
    override: resolveAssistantTurnRouteOverride(
      input,
      resolved.session.target,
    ),
    sessionTarget: resolved.session.target,
  }).codexRoute
}

function resolveAssistantTurnRouteOverride(
  input: AssistantMessageInput,
  baseTarget: AssistantModelTarget | null,
): AssistantProviderConfigInput | null {
  const messageOverride = compactAssistantProviderConfigInput(input)
  const automationBaseTarget = applyAssistantProviderConfigOverrideToTarget(
    baseTarget,
    messageOverride,
  )
  const automationOverride =
    resolveAutomationAssistantTargetOverrideForTarget(
      input.assistantTargetOverride,
      automationBaseTarget,
    )

  return compactAssistantProviderConfigInput({
    ...(messageOverride ?? {}),
    ...(automationOverride ?? {}),
  })
}

function applyAssistantProviderConfigOverrideToTarget(
  baseTarget: AssistantModelTarget | null,
  override: AssistantProviderConfigInput | null,
): AssistantModelTarget | null {
  if (!override) {
    return baseTarget
  }

  return resolveAssistantExecutionPlan({
    defaults: null,
    override,
    sessionTarget: baseTarget,
  }).primaryTarget
}
