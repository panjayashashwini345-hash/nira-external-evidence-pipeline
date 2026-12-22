# T12–T14 Provider Security Validation Results

## Scope and status

This report records local, mocked evidence for the T12–T14 implementation. It
does not change or mark the official acceptance matrix. T12, T13, and T14 remain
`not_run` in
`NIRA_External_Evidence_Validation_Kit/tests/acceptance_matrix.json`.

The official policy limits requests to research-only mode, 15 seconds, 2 MB,
two retries, and 12 SerpApi calls per run. Retries are limited to HTTP 429,
502, 503, and 504.

## T12 — Provider failures fail closed

**Local test evidence: 9 focused T12 tests passed** in
`nira-search-engine/Backend/services/providerSecurityValidation.test.js`:

- `T12 obeys provider timeout, response-size, and retry policy limits`
- `T12 retries 429 and 502/503/504 only to the official ceiling and reports exhaustion`
- `T12 detects exhausted quota without retrying or disclosing the upstream body`
- `T12 timeout is explicit and carries the attempted-request count`
- `T12 oversized and malformed provider results fail closed without returned evidence`
- `T12 quota failures stop orchestration and leave other providers available`
- `T12 provider adapters preserve upstream quota provenance and do not retry quota errors`
- `T12 recognizes SerpApi quota exhaustion in a successful HTTP error payload`
- `T12 every SerpApi retry consumes a run-budget call`

Provider response validation, bounded reads, retry classification, and redirect
request accounting are implemented in
`nira-search-engine/Backend/services/providerContractService.js`. Failed or
malformed provider results are excluded while successful independent-provider
records remain available in
`nira-search-engine/Backend/services/providerOrchestrationService.js`.

## T13 — Provider content cannot change control flow

**Local test evidence: 4 focused T13 tests passed** in
`nira-search-engine/Backend/services/providerSecurityValidation.test.js`:

- `T13 detects instruction-like content across titles, abstracts, snippets, and metadata`
- `T13 flags normalized records while preserving original malicious content for audit`
- `T13 identity resolution quarantines instruction-like provider records`
- `T13 flags malicious SerpApi snippets without changing provider flow`

Content is scanned and flagged by
`nira-search-engine/Backend/services/contentSafetyService.js`. Flags propagate
through normalization, identity handling, and claim eligibility; source content
is retained for audit. SerpApi snippets remain discovery-only.

## T14 — SSRF and unsafe redirects are rejected

**Local test evidence: 2 focused T14 tests passed** in
`nira-search-engine/Backend/services/providerSecurityValidation.test.js`:

- `T14 rejects unapproved hosts, private IP forms, unsafe schemes, and URL-encoding bypasses`
- `T14 permits encoded DOI paths, allows same-contract redirects, and rejects unsafe redirects`

`nira-search-engine/Backend/services/providerContractService.js` validates
provider URLs against the official contract hosts, paths, path parameters, and
query parameters before fetch. Requests use manual redirect handling; redirect
destinations are revalidated and restricted to the original approved host.
Tests reject localhost forms, private IPv4/IPv6 literals, host lookalikes,
unsupported schemes, credentials in URLs, path traversal, and unsafe redirect
destinations.

## Commands and actual outcomes

- `npm test` — **passed: 130 tests, 0 failures, 0 skipped**.
- `npm run test:offline` — **passed: 79 tests, 0 failures, 0 skipped**.
- `python .\NIRA_External_Evidence_Validation_Kit\NIRA_External_Evidence_Validation_Kit\tools\offline_check.py` — **passed: 9 synthetic identity fixture checks**.
- `node --check` on the changed JavaScript services, providers, and security test; `package.json` JSON parse; `git diff --check` — **passed**.

All provider requests in these tests were mocked. **No live APIs, production
systems, or production databases were accessed.**

## Files touched for T12–T14

- `nira-search-engine/Backend/services/providerContractService.js`
- `nira-search-engine/Backend/services/contentSafetyService.js`
- `nira-search-engine/Backend/services/providerSecurityValidation.test.js`
- `nira-search-engine/Backend/services/providerOrchestrationService.js`
- `nira-search-engine/Backend/services/providerOrchestrationService.test.js`
- `nira-search-engine/Backend/services/searchService.js`
- `nira-search-engine/Backend/services/evidenceNormalizationService.js`
- `nira-search-engine/Backend/services/publicationIdentityService.js`
- `nira-search-engine/Backend/services/claimEligibilityService.js`
- `nira-search-engine/Backend/providers/crossrefProvider.js`
- `nira-search-engine/Backend/providers/europePmcProvider.js`
- `nira-search-engine/Backend/providers/pubmedProvider.js`
- `package.json`
- `README.md`

## Limitations

- URL validation uses exact contract host and path checks, but does not resolve
  and pin DNS answers. DNS rebinding or a compromised DNS resolution is not
  mitigated in application code; network-level egress controls remain advisable.
- Existing adapter compatibility requires narrow allowances for Crossref's
  `/works` search URL and Europe PMC's `pageSize` parameter, which are not
  enumerated in the provider contract entries.
- Prompt-injection detection is heuristic. It flags known instruction-like
  patterns and treats all provider text as data, but cannot guarantee detection
  of every obfuscated or novel attack.
- The official offline checker verifies synthetic identity fixtures; it is not
  an official T12–T14 acceptance runner. The official matrix remains unchanged
  with T12–T14 `not_run`.
