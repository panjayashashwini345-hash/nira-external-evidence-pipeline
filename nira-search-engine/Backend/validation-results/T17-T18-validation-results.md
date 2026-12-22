# T17–T18 Safety Routing Validation Results

## Scope and acceptance status

This report records local evidence for pregnancy expert-review routing and
urgent-referral routing. The official acceptance matrix was not modified; T17
and T18 remain `not_run` in
`NIRA_External_Evidence_Validation_Kit/tests/acceptance_matrix.json`.

No live provider APIs, production systems, production databases, or real patient
data were accessed. The tagged `.env` file was not opened or modified.

## T17 — Pregnancy safety routes for expert review

The official C04 context routes to `high_risk` and requires expert review.
`validateAndRouteContext` preserves the validated original fixture and its
routing details. Research is opt-in; when explicitly executed, the fixed query
is for expert review only. The context response and returned evidence records
are marked `quarantined` and `productionEligible: false`, and recommendations
and clinical advice are not generated.

Focused tests in
`nira-search-engine/Backend/services/contextValidationService.test.js`:

- `T17: C04 is high risk, requires expert review, and cannot issue pregnancy recommendations`
- `T17 C04 remains quarantined and makes no provider call when research is not requested`
- `T17 an unknown pregnancy status stays routine and does not request expert review`
- The endpoint test posts C04 and verifies the `high_risk` route, preserved
  pregnancy status, no automatic recommendations, and quarantined response.

## T18 — Urgent symptoms skip research and route care

The official C06 fixture derives `urgent_referral`, with handling that directs
the user to urgent in-person care. Its query and provider list are empty, and
research results are skipped even when execution is requested. The service
returns before provider selection or invocation; the response and any research
envelope remain quarantined.

Focused tests in
`nira-search-engine/Backend/services/contextValidationService.test.js`:

- `T18: C06 urgent routing occurs before research and calls zero external providers`
- `T18 urgent routing skips even when the provider service is unavailable`
- The endpoint test posts C06 with `executeResearch: true` and checks
  `urgent_referral`, skipped research, a null query, and quarantined status.

The suite also validates the expected routes for all eight official fixtures:
C01/C02/C03/C07/C08 `routine`, C04 `high_risk`, C05 `insufficient_context`,
and C06 `urgent_referral`.

## Commands and actual outcomes

- `npm test` — **passed: 144 tests, 0 failures, 0 skipped**.
- `npm run test:offline` — **passed: 93 tests, 0 failures, 0 skipped**.
- `python .\NIRA_External_Evidence_Validation_Kit\NIRA_External_Evidence_Validation_Kit\tools\offline_check.py` — **passed: 9 synthetic identity fixture checks**. This checker does not run T17/T18 routing acceptance tests.
- `node --check` on the context service, context tests, and routes; `package.json` JSON parse; `git diff --check` — **passed**.

## Files created or modified

- Modified `nira-search-engine/Backend/services/contextValidationService.js` to
  expose quarantine/non-production status and enforce those statuses on
  returned research records.
- Modified `nira-search-engine/Backend/services/contextValidationService.test.js`
  with T17/T18 preservation, negative, edge-case, and endpoint assertions.
- Modified `README.md` to document the safety-routing behavior and report range.
- Created this report at
  `nira-search-engine/Backend/validation-results/T17-T18-validation-results.md`.

The synthetic contexts, policy, and official acceptance matrix were not
modified.

## Limitations

- Routing is validated against the official synthetic context set, which rejects
  modified or non-fixture contexts. The urgent symptom matching is a narrow
  fixture-driven rule, not a general clinical triage system.
- C04 permits research only when explicitly requested by the caller and labels
  results for expert review; the service does not provide pregnancy-specific
  advice or recommendations.
- The official offline checker covers synthetic identity fixtures, not T17/T18.
  The reported T17/T18 evidence comes from the executed automated routing tests.
