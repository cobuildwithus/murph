# Resolve accepted challenge tasks against the Time catalogue

Status: completed
Created: 2026-12-04
Updated: 2026-12-04

Use the frozen catalogue for exact titles and provider choices. Preview and settlement preparation share admission, abstention, dose interpretation and the cache. Only server-owned historical terms supply a credited day's task. Unresolved text leaves no cache record.

Verify private preview admission, both digest epochs, duplicate insertion, failure paths, historical terms, and the labelled research corpus. Run the Web typecheck, focused tests and diff checks before handing off the local commit.

## Evaluation on the 392 time-2 labels

The evaluation environment lacked `OPENAI_API_KEY`. Live precision, recall, and calibration await a provider run. The provisional class, validity and dose confidence threshold is 0.95.

The independent stub classified 7 of 237 positive labels, with 7 correct doses and zero false priced classes across all 392 rows. Running had precision 6/6 and recall 6/22. Walking had precision 1/1 and recall 1/18. The other 22 labelled classes had zero recall and no predictions. The remaining catalogue classes have no positive labels. The corpus has 155 negatives.

A separate replay supplied the expected class to isolate the dose and unit logic. All 237 expected doses passed across the 24 labelled classes, including class-only bodyweight tasks. Replay measures the conversion and validation contract. The evaluator prints each class's numerator and denominator and identifies any false price by corpus row.

Focused verification passed the 53 resolver, route and storage-guard tests and a separate PostgreSQL concurrency and constraint test. The Web typecheck, raw-log guard, provider-request guard and documentation checks passed.
Completed: 2026-12-04
