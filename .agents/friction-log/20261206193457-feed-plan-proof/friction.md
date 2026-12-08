---
title: 'Feed plan proof rejects a correct page on PostgreSQL 17.2'
severity: 'minor'
issue: 'cobuildwithus/murph#5722'
---

## Expected Behavior

The feed pagination proof accepts an indexed seek that returns the expected synthetic page and bounds the work per author.

## Current Behavior

On PostgreSQL 17.2 the query returns all 21 expected posts in order. Its top plan node also reports 21 rows. The assertion on the nested index scan expects 21 rows and receives 10.

## Minimal Reproducible Example

Apply the Web migrations to an isolated loopback test database. Enable the PostgreSQL concurrency tests and run the health-wins-feed-plan-postgres.test.ts file with the hosted Web Vitest config.

## Context

The same assertion failed on the unmodified base and the experiment-card branch. Inspect the scan's loop count and rows per loop before choosing a plan assertion.
