# T09–T11 Validation Results

## Scope and safeguards

Validation used only synthetic validation-kit fixtures and local tests. No live APIs, production systems, or production databases were accessed. The official `acceptance_matrix.json` was not modified; its T09–T11 entries remain `not_run`.

The local eligibility endpoint is `POST /api/search/claim/eligibility`. It never approves a claim: `claimSupportAllowed` and `productionEligible` remain `false`.

## T09 — Identity conflicts

| Test ID | Result | Evidence |
| --- | --- | --- |
| T09-F02 | Pass: conflicting DOI values yield `identity_conflict`; both provider records and their provenance remain available and quarantined. | `services/publicationIdentityService.test.js` — official fixture F02; `services/claimEligibilityService.test.js` — “T09 F02 and F09 identity conflicts remain quarantined and cannot support claims” |
| T09-F09 | Pass: same DOI with conflicting titles is quarantined and neither title nor source provider is discarded. | `services/publicationIdentityService.test.js` — official fixture F09; `services/claimEligibilityService.test.js` — “T09 F02 and F09 identity conflicts remain quarantined and cannot support claims” |
| T09-IDENTIFIERS | Pass: mismatched PMID and PMCID values, and a malformed supplied DOI, are identified as conflicts. | `services/publicationIdentityService.test.js` — “T09 quarantines mismatched PMID and PMCID values even when DOI matches”; “T09 treats malformed supplied identifiers as conflicts and retains missing metadata as unknown” |
| T09-METADATA | Pass: contradictory dates, journals, authors, or publication types are reported and records remain quarantined. Missing metadata and lower-precision dates alone are not treated as contradictions. | `services/publicationIdentityService.test.js` — “T09 quarantines conflicting publication metadata without discarding provenance”; “T09 compares publication-date precision without treating absent components as conflicts” |

## T10 — Integrity status and claim blocking

| Test ID | Result | Evidence |
| --- | --- | --- |
| T10-F04 | Pass: a record explicitly marked retracted is `blocked_retracted`; provider attribution is retained. | `services/claimEligibilityService.test.js` — “T10 F04 blocks a retracted publication and retains its provider provenance” |
| T10-LINKED-SOURCE | Pass: a retraction finding retains its source provider, URL, title, and relationship details. | `services/claimEligibilityService.test.js` — “T10 preserves linked retraction source details from integrity checks” |
| T10-CORRECTION-CONCERN | Pass: corrected publications and expressions of concern require review and are not classified as retractions. | `services/claimEligibilityService.test.js` — “T10 correction and expression-of-concern notices require review but are not retractions” |
| T10-NOTICE-DISTINCTION | Pass: a separate retraction notice is represented as `retraction_notice`, not as a retracted original publication. | `services/claimEligibilityService.test.js` — “T10 distinguishes a retraction notice from a retracted original publication” |
| T10-UNCERTAINTY | Pass: `unable_to_verify` remains explicit; `no_known_integrity_notice_found` is not treated as proof of absence or as approval. | `services/claimEligibilityService.test.js` — “T10 preserves unavailable and no-notice uncertainty without treating either as approval” |

## T11 — Discovery snippets and missing content

| Test ID | Result | Evidence |
| --- | --- | --- |
| T11-F03 | Pass: fixture F03 remains `insufficient_evidence`; its snippet is marked discovery-only, abstract stays missing, and study design/sample size remain `not_assessable`. | `services/claimEligibilityService.test.js` — “T11 F03 snippets stay discovery-only and missing abstract details are not invented” |
| T11-SUMMARY | Pass: summary/snippet text and unlicensed full text do not become evidence; missing content stays missing. | `services/claimEligibilityService.test.js` — “T11 does not treat summary text as an abstract or fill missing full text” |
| T11-SERP-ABSTRACT | Pass: text from a SerpApi discovery record is rejected even if mislabeled as an abstract. | `services/claimEligibilityService.test.js` — “T11 ignores a SerpApi snippet even if mislabeled as abstract text” |
| T11-E01-E03 | Pass: the synthetic extraction examples remain quarantined and do not produce approved claims. | `services/claimEligibilityService.test.js` — “T11 synthetic extraction fixtures cannot turn text into an approved claim” |

## Executed checks

- `npm test`: **115 passed, 0 failed**.
- `npm run test:offline`: **64 passed, 0 failed**.
- `python .\NIRA_External_Evidence_Validation_Kit\NIRA_External_Evidence_Validation_Kit\tools\offline_check.py`: **9 synthetic identity fixtures passed**.
- `node --check` for the modified identity service, claim eligibility service, and search routes: passed.
- `package.json` JSON parse and `git diff --check`: passed.

## Limitations

- There is no separate extraction service in the existing project. These tests use the current evidence assessment behavior and exercise claim eligibility; they do not implement or certify general-purpose claim extraction.
- Provider journal abbreviations, author-name variants, and differing publication-type vocabularies may be conservatively flagged for review. The resolver does not automatically reconcile these variations.
- An abstract or licensed full text being available does not establish claim validity. Human review is still required, and no scientific-quality or clinical assessment is performed.
- Integrity checks can only report metadata returned by queried sources. Provider unavailability and “no known notice found” remain uncertain outcomes.
