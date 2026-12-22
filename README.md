# nira-external-evidence-pipeline

## Validation-kit provider checks

Provider adapters read their request limits and provider definitions from the supplied
validation-kit contracts. SerpApi credentials are read only from `SERPAPI_KEY`.
Search-engine listings and snippets are discovery-only metadata, not scientific evidence.
Publication identity matches remain quarantined and are never production-eligible.
Outbound requests are restricted to provider-contract hosts and paths, use bounded
timeouts/retries/response sizes, and validate redirects before following them.
Provider text is treated as untrusted data; instruction-like content is flagged
without changing provider selection or approval state.

With the API running on port 5000, the added checks are available at:

- `GET /api/search/google-scholar?q=...`
- `GET /api/search/europepmc/fulltext/:pmcid` (returns license/status metadata, not full text)
- `GET /api/search/crossref/resolve?doi=...&title=...&year=...`
- `GET /api/search/indian-dermatology/case?caseId=C01`
- `POST /api/search/publication/identity` with `{ "records": [...] }`
- `POST /api/search/claim/eligibility` with `{ "record": {...}, "identityResult": {...}, "integrityResult": {...} }`

Run the mocked contract and identity checks without external API calls using
`npm run test:offline`. Claim eligibility is fail-closed: retracted publications,
identity conflicts, and untrusted records cannot support claims; corrections and
expressions of concern remain distinct review states; snippets are discovery-only.
The endpoint never approves claims or infers study details from missing content.
`scientificEvidenceService.js` provides source-anchored, quarantined extraction
and comparison of findings across distinct DOI/PMID-identified studies.
Context routing quarantines research results, sends pregnancy contexts for
expert review, and skips provider calls for urgent-referral contexts.
Search replay uses stable identifier-based deduplication and retains source
metadata; SerpApi retries and concurrent attempts share the per-run call budget.
The T09–T24 synthetic validation results are recorded separately under
`nira-search-engine/Backend/validation-results/`.

## Final validation-kit controls

Publication records carry an access assessment (`open_access`, `licensed`,
`restricted`, or `unknown`). Full text is removed from normalized stored
metadata unless an explicitly recognized license permits retention; Europe PMC
full text remains transient and is never returned by the full-text endpoint.

Research review decisions are exposed at `POST /api/search/evidence/review`;
authorized audit history is at
`GET /api/search/evidence/review/:recordId/audit`. The server requires trusted
authentication middleware to set `req.auth.reviewer` with an `id` and roles.
The request body cannot supply reviewer identity. `evidence_reviewer` may
reject, accept for research review, or revoke an accepted research decision.
These decisions never create production approvals or make evidence
production-eligible. Audit history is process-local and is lost on restart;
no production persistence is configured.

Provider errors, evidence metadata, extracted source text, and reviewer reasons
use shared credential redaction. Root ignore rules exclude `.env` variants and
private key files while permitting `.env.example` templates. T22–T24 test
evidence is reported separately in
`nira-search-engine/Backend/validation-results/T22-T24-validation-results.md`.