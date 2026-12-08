---
title: 'Private You golden generator needs two workspace builds on a fresh checkout'
severity: 'minor'
issue: 'cobuildwithus/murph#5663'
---

## Expected Behavior

The reproduction instructions give every prerequisite for regenerating the synthetic private views.

## Current Behavior

With dependencies installed and no workspace builds, the documented generator stops while resolving the compiled contracts package. The generator also reads compiled health metrics.

## Minimal Reproducible Example

In a newly installed worktree, run `pnpm exec tsx apps/web/scripts/health-you/views.ts`. Build the contracts and health-metrics packages and repeat the command. It then writes all thirteen fixtures.

## Context

The R24 port documents the two prerequisite builds in the private You README.
