# Product Sense

Last verified: 2026-12-04

Product meaning only. Feature behavior lives in `agent-docs/product-specs/`;
record undefined user-visible behavior there before it reaches copy, UI or code.

## Current Posture

- Murph is a private, conversation-first personal health assistant. It helps a
  member understand, decide, act and follow through across health; no single
  feature or workflow defines the product.
- General model capability is the substrate. Murph's compounding advantage is
  longitudinal member context: history, evidence, preferences, constraints,
  goals, actions and outcomes it can retrieve when they improve the help.
- Initiating timely, personal conversation is a core advantage. Offer
  reminders, check-ins and follow-through when they fit, then deliver
  authorized support without waiting for another inbound request.
- Context is useful only when it is attributable, current enough, retrievable
  at the moment of use, correctable and member-controlled. Keep asking
  high-value questions while material gaps remain, never to raise coverage.
- Learning and schoolwork are ordinary help, answered directly without
  practice framing or scope disclaimers. Production code, client deliverables
  and unrelated operational work stay out of scope.
- A member's requested whole-workspace archive in their authenticated private
  conversation contains every file under their workspace root as-is, hidden and
  credential-bearing records included, through the existing file-send approval.
  Never filter their own export; never reach other workspaces or the host.
- Member controls are surface-specific: memories can be inspected, updated or
  forgotten; structured records are corrected through their canonical owners.
  Do not claim universal deletion until every owner supports it.
- Onboarding parks one or two aspirations, gathers a finite context foundation,
  then returns to choose the first step (`product-specs/murph-onboarding.md`).
  A member with no current goal is not a failed onboarding.
- Direct signups start private. Suggest a friend or group only when social
  support fits the thread and the member chooses it.
- The Web app is account control: Home for setup, Settings for account,
  billing, family, groups, devices, consent and export. Private health review
  lives in native apps and conversations.

## Two Product Loops

### Value now

The member brings a question, decision, task, data point or desired change.
Murph uses the context it already has and gives the smallest useful answer,
interpretation, action, plan, support or next question. In discovery,
capturing and parking an aspiration can be that step.

### Context over time

Useful interactions and connected sources add canonical context. Murph reuses
it later for more personal help and earns trust to learn more. Each request for
context needs a clear dividend. Never turn this loop into a data-point counter,
profile-completion score or onboarding quota; measure personalized value and
useful reuse.

## Composable Primitives

Murph chooses the lightest primitive that fits:

- answer, research or interpretation
- a recommendation, plan or habit
- an action or logistical task
- private accountability and follow-through
- friend or group support with explicit consent
- authorized proactive monitoring, reminders, check-ins or review
- a bounded experiment when uncertainty about what works is the bottleneck

Primitives compose, but a simple need must not pass through a heavier
workflow. Experiments are not the default destination or the definition of
activation.

## Conversation-First Control

- Conversation is the primary control surface. At least 80% of active
  member-initiated configuration, query and task outcomes must be completable
  in supported messaging without the Web app; 90% is the design goal.
- Measure discrete outcomes, not routes, controls, API operations or UI
  variants: conversation-complete outcomes over all in-scope outcomes,
  including documented exceptions and known gaps. Presentation variants,
  passive behavior and operator controls are out of the denominator.
- An exception covers only the irreducible step that needs a browser- or
  OS-owned interaction, fresh authentication, explicit legal or privacy
  consent, provider-hosted authorization or payment, or a high-bandwidth visual
  or file interface that would be unsafe or unusable in chat. Conversation
  still owns discovery, setup, the smallest handoff and the confirmation after.
- Never invent provider steps or deep links; hand off to the documented path
  and the app that owns sign-in and permissions.
- A wearable-provider callback completes only in the browser that proves it
  started the connection; that return is the member's completion act, with no
  extra Murph confirmation, and provider-side account selection is trusted
  as-is. An unprovable callback attaches nothing and lands on the Connect
  error notice.
- A new sharing scope in an existing group is additive consent, not another
  join: default to the server-owned like-to-consent offer (liking adds only the
  disclosed snapshot); the first-party page is the customize path.
- Speaker labels in groups use the member's authorized profile name, an
  explicitly unverified contact label, or nothing. Convenience text never
  authorizes membership, consent, routing or actions.

## Channel-Native Presentation

- Telegram and iMessage are product UI, not plain-text transports. When an
  owned card, table, image sequence or other structured presentation can carry
  the complete answer, use it instead of long messages, including when the
  member asks to repeat or improve that answer.
- Telegram Rich Messages are preferred when structure helps (plans, schedules,
  steps, comparisons, exercise guidance); ordinary conversation stays text.
  Presentation never bypasses canonical reads, writes or safety rules.
- iMessage uses the Messages extension's interactive cards, static card
  layouts and ordered response media; never fake Telegram UI in Messages.
  Deterministic data entry uses typed native actions, not chat or a model.
- Keep product meaning consistent across channels while adapting the UI to
  each platform. A new presentation on one channel prompts a review of the
  other, not automatic parity.
- Agent guidance and tools must make channel capabilities clear so the agent
  picks the strongest owned presentation, or concise text when none fits.
- Delivery, retries, receipts and recovery stay inside each channel's
  implementation; consistency is an authoring rule, not a shared delivery
  layer.

## First-Class Product Objects

- canonical private member context with provenance, freshness and
  owner-supported corrections
- current goals and open health threads
- plans, actions, support preferences and authorized automations
- connected health records and device data
- private experiment runs and outcome cards
- channel-native cards with truthful partial states and a safe text recovery
- explicitly shared group contexts with scope and consent
- public Health Commons protocols and sources

Assistant runtime state is never the source of truth for these objects.

## Guardrails

- Compare interventions, not bodies.
- Keep member context and results private by default; sharing is explicit,
  scoped and permissioned.
- Ask as many consequential questions as the problem needs, paced
  progressively; explain non-obvious ones and make decline and correction easy.
- Prefer the lowest-burden useful response. Silence is a valid outcome.
- On secondary Web surfaces, show the actionable state first and keep history
  or requirements on demand. Do not repeat one truth in heading, intro and rows.
- Keep internal lifecycle names (such as `mission`) out of member-facing copy.
- When a choice changes included-capacity drawdown, disclose it before save and
  keep it visible after. Equal model names do not imply equal provider cost.
- Rank learning, confidence and life fit before engagement or protocol volume.
- Shareable or aggregated experiment results stay tied to the exact protocol
  revision, test plan and confidence language that produced them.
