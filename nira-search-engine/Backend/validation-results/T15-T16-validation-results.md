# T15–T16 Scientific Evidence Validation Results

## Scope and acceptance status

This report records local automated test evidence for the T15 and T16
implementation. The official acceptance matrix was not modified; T15 and T16
remain `not_run` in
`NIRA_External_Evidence_Validation_Kit/tests/acceptance_matrix.json`.

No live provider APIs, production systems, production databases, or real patient
data were accessed. The tagged `.env` file was not opened or modified.

## T15 — Conservative scientific extraction

Implemented in `nira-search-engine/Backend/services/scientificEvidenceService.js`.
Extraction is limited to explicit patterns in supplied source text and returns
source spans, the unchanged source text, and supplied provider provenance.
Unreported sample sizes, effects, outcomes, confidence intervals, and p-values
remain `null`. Study types are labeled as randomized trial, observational,
laboratory, other, or unavailable. The service does not turn associations into
causal claims, and laboratory-only text cannot support clinical inference.

Every generated evidence record remains `quarantined` and
`production_eligible: false`; no claim is approved.

**Focused automated results: 7 T15 tests passed** in
`nira-search-engine/Backend/services/scientificEvidenceService.test.js`:

- `T15 fixture E01 extracts only explicitly supplied facts`
- `T15 fixture E02 extracts only explicitly supplied facts`
- `T15 fixture E03 extracts only explicitly supplied facts`
- `T15 keeps absent effect and uncertainty values null and retains explicit source spans`
- `T15 extracts reported confidence intervals and p-values without calculating them`
- `T15 rejects missing source text rather than generating an extraction`
- `T15 classifies an explicitly named non-study source as other`

Fixtures are read from
`NIRA_External_Evidence_Validation_Kit/fixtures/extraction_cases.json`.

## T16 — Contradictory independent evidence

The same service groups provider records by shared DOI, PMID, or PMCID and uses
`nira-search-engine/Backend/services/publicationIdentityService.js` to identify
conflicting publication metadata. Contradictions are reported only when
independently identified studies explicitly name the same normalized outcome
and population and report opposing recognized directions. Each study's source
records, findings, text, and provenance are retained. Duplicate records count
as one evidence unit; conflicting identities are not merged. Incomplete or
non-comparable findings remain `not_assessable`.

No winning study or clinical recommendation is selected. Results remain
quarantined and production-ineligible.

**Focused automated results: 4 T16 tests passed** in
`nira-search-engine/Backend/services/scientificEvidenceService.test.js`:

- `T16 retains contradictory findings from independent studies without choosing a winner`
- `T16 counts duplicate provider records for one DOI or PMID as one evidence unit`
- `T16 does not merge conflicting DOI values that share a PMID`
- `T16 leaves incomplete outcome findings unassessed and preserves the records`

## Commands and actual outcomes

- `npm test` — **passed: 141 tests, 0 failures, 0 skipped**.
- `npm run test:offline` — **passed: 90 tests, 0 failures, 0 skipped**.
- `python .\NIRA_External_Evidence_Validation_Kit\NIRA_External_Evidence_Validation_Kit\tools\offline_check.py` — **passed: 9 synthetic identity fixture checks**. This checker does not run T15 or T16 extraction/contradiction acceptance checks.
- `node --check` on the new service and test, `package.json` JSON parse, and `git diff --check` — **passed**.

## Files created or modified

- Created `nira-search-engine/Backend/services/scientificEvidenceService.js`.
- Created `nira-search-engine/Backend/services/scientificEvidenceService.test.js`.
- Created this report at `nira-search-engine/Backend/validation-results/T15-T16-validation-results.md`.
- Modified `package.json` to include the new tests in `npm test` and `npm run test:offline`.
- Modified `README.md` to document the service and report range.

The official fixtures, policy, evidence-record example, and acceptance matrix
were not modified.

## Limitations

- Extraction uses conservative text patterns, not a general scientific NLP
  model. Unsupported wording stays unavailable; patterns can miss valid facts
  or misread unusual phrasing and require expert review.
- Contradiction checks require exact normalized outcome and population matches
  and a limited set of explicit opposing directions. They do not pool statistics,
  judge clinical importance, or resolve differences in study methods,
  measurement scales, or risk of bias.
- Records without a stable DOI/PMID/PMCID, and records with identity conflicts,
  are not counted as confirmed independent evidence units.
- These checks are metadata/extraction safeguards, not clinical validation or
  scientific quality assessment.
