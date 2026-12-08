---
title: 'Device snapshot replay tests intermittently disagree on checkpoint order'
severity: 'minor'
issue: 'cobuildwithus/murph#5677'
---

## Expected Behavior

The retained-wake tests should consistently show that a restored invocation acknowledges its previous checkpoint and processes the new wake once.

## Current Behavior

The assistant-runtime coverage shard for PR #5672 observed an extra pass start and checkpoint in both default retained-wake cases. The same head passed on retry. A focused local run also failed intermittently in the staged case when the synthetic mailbox entry was still pending at snapshot creation. The cause is undetermined.

## Minimal Reproducible Example

Run the two synthetic cases with `pnpm --dir packages/assistant-runtime exec vitest run --config vitest.config.ts test/hosted-runtime-device-single-snapshot.test.ts -t 'default / new-wake-(staged|empty)-retained'`. Compare with the full assistant-runtime coverage shard.

## Context

The candidate removed a standalone development benchmark. Its diff did not touch device synchronization, runtime code or tests. The initial [coverage job](https://github.com/cobuildwithus/murph/actions/runs/47484916433/job/145564422195) and successful second attempt used the same commit.
