---
title: 'Instruction budget regeneration rewrites every unrelated ceiling'
severity: 'minor'
issue: 'cobuildwithus/murph#5717'
---

## Expected Behavior

Regenerating the assistant-engine instruction budgets after adding one tool or growing one skill changes only the entries that are new or over their ceiling, so the reviewed diff shows the intended growth.

## Current Behavior

MURPH_UPDATE_INSTRUCTION_BUDGETS=1 resets every ceiling to the measured size plus 3 percent. Unrelated skills, tools, prompt routes and rosters move up or down in the same diff, so the author restores the old table by hand and edits only the needed entries.

## Possible Solution

Have the update mode add missing entries and raise only ceilings that the current measurement exceeds, with a separate opt-in flag for a full reset.

## Minimal Reproducible Example

Add a short sentence to one skill's SKILL.md so it grows past its ceiling, run the documented update command from test/instruction-budgets.test.ts, and inspect git diff of test/support/instruction-budgets.json: dozens of unrelated ceilings change alongside the one skill.

## Context

Hit while adding a dynamic tool and a short skill section in packages/assistant-engine.
