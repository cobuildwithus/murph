---
title: 'Complete provider-input evidence lacks a target token counter for scripted captures'
severity: 'minor'
issue: 'cobuildwithus/murph#5665'
---

## Expected Behavior

A reviewer can reproduce the complete first-request byte and token figures required by the pull-request template using identical synthetic fixtures and the production model's tokenizer.

## Current Behavior

The scripted Responses harness captures the decoded first request and can measure its UTF-8 size. Its usage counters are synthetic. The workspace has no verified GPT-6.2 Sol tokenizer for this input. The completion contract asks for exact token fields without naming a supported counting lane or documenting how to mark a byte-only capture.

## Minimal Reproducible Example

Run the opt-in assistant-engine first-input measurement with a synthetic private or group turn. Compare its output with the initial provider input section of the pull-request template. It reports a model and byte count, with no exact target token count.

## Possible Solution

Document an approved model-matched counter or a supported byte-only disposition in the completion contract. Report the tokenizer identity when counts are available.

## Context

This affects candidate preparation for changes to instructions, tools and conditional navigation context.
