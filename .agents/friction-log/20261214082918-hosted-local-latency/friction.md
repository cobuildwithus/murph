---
title: 'Hosted-local latency benchmarks reject valid snapshot setup as an intervention or retry'
severity: 'minor'
issue: 'cobuildwithus/murph#5754'
---

## Expected Behavior

Both latency benchmarks should distinguish local fixture creation from a measured run and reject extra interventions or recovery attempts during that run.

## Current Behavior

Uploading the encrypted hot fixture writes a locator through the test harness, so the passive teardown check fails. The established cold trial creates a checkpoint with an earlier invocation and restarts the Worker while retaining PostgreSQL. Requiring generation one on the next invocation rejects a normal first attempt after setup.

## Possible Solution

Count the single locator write explicitly. Compare the measured generation with the generation immediately before the request. Keep the single-attempt, cold-restore and successful-send checks.

## Minimal Reproducible Example

With a fresh local test database and stub providers, run the hot admission scenario with a synthetic vault. Then run the cold start benchmark with the established encrypted snapshot target. Inspect the teardown counter and the first generation following setup.

## Context

The benchmark changes in this task cover these setup assumptions. The separate database reset issue is already tracked.
