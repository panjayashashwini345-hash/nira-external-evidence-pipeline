# T19-T21 Validation Results

## Scope and outcomes

Validation used synthetic data and mocked provider requests only. No live APIs, production systems, production databases, or real patient data were accessed.

| Test ID | Requirement | Executed evidence | Outcome |
| --- | --- | --- | --- |
| T19 | Research-only governance; evidence remains quarantined; no production write or approval route | `Backend/services/governanceReplayBudget.test.js` checks fail-closed policy/quarantine outputs and verifies candidate write/approval routes are not registered. | Focused assertions passed. This does not prove the absence of every possible external persistence path; no production database adapter or write path was identified in the inspected project. |
| T20 | Replay preserves provenance and stable deduplication | `Backend/services/governanceReplayBudget.test.js` compares identical and reordered provider responses, retained identifiers/timestamps/metadata, and deduplicated output. | Focused assertions passed. |
| T21 | Retry attempts count toward the 12-call SerpApi run budget; concurrent calls cannot exceed it | `Backend/services/governanceReplayBudget.test.js` covers failed attempts, retries, the budget boundary, and concurrent calls. Related adapter coverage is in `Backend/services/providerContractValidation.test.js`. | Focused assertions passed using mocked requests in one Node.js process. |

## Executed commands and results

- `npm test` - passed: 151 tests, 0 failures, 0 skipped.
- `npm run test:offline` - passed: 100 tests, 0 failures, 0 skipped.
- `python .\NIRA_External_Evidence_Validation_Kit\NIRA_External_Evidence_Validation_Kit\tools\offline_check.py` - passed: 9 synthetic identity fixture checks. The checker does not validate T19-T21.
- `node --check` on the changed JavaScript implementation and test files - passed.
- `node -e "JSON.parse(require('fs').readFileSync('package.json', 'utf8'))"` - passed.
- `git --no-pager diff --check` - passed for tracked changes.

The official acceptance matrix was not modified; T19, T20, and T21 remain `not_run`. Passing local automated tests are implementation evidence, not official acceptance-matrix approval.

## Milestone files created or modified

- Added `Backend/services/providerContractService.js` to validate the official research-only governance and bounded provider request policy.
- Modified `Backend/services/evidenceNormalizationService.js` to retain stable ordering/provenance and force normalized records to remain quarantined and production-ineligible.
- Added `Backend/services/governanceReplayBudget.test.js` for focused governance, replay, and budget assertions.
- Added/updated `Backend/services/providerContractValidation.test.js`, `Backend/services/providerOrchestrationService.test.js`, and `Backend/services/duplicateDetectionService.test.js` for policy and order-independent assertions.
- Modified root `package.json` to include the focused tests in the full and offline test commands.
- Modified root `README.md` to document the implemented validation coverage.
- Added this report.

## Limitations

- The tests mock provider HTTP calls and do not establish live provider availability.
- The budget concurrency check covers concurrent calls sharing one in-process run context; it does not test coordination across multiple Node.js processes or distributed workers.
- Route checks establish that the tested candidate write/approval endpoints are unavailable; they are not a formal audit of external infrastructure or deployments.
- The official offline checker covers nine synthetic identity fixtures, not T19-T21.
- T19-T21 remain officially unrun in the supplied acceptance matrix.
