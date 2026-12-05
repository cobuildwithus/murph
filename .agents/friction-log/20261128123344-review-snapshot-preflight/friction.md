---
title: 'Review snapshot preflight misses an incompatible companion packager'
severity: 'minor'
issue: 'cobuildwithus/murph#5662'
---

## Expected Behavior

A companion snapshot preflight checks that both packagers accept the requested output directory before assembling either archive.

## Current Behavior

The primary archive finishes first. The iOS companion packager then rejects the output-directory argument and the review cannot start.

## Minimal Reproducible Example

Provide the review command with a clean iOS companion checkout and its matching PR head using the documented companion descriptor. The companion rejects the --out-dir flag.

## Context

Paired API and client changes need separate review invocations until both packagers support the same interface.
