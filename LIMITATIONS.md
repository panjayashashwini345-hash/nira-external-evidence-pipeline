# Final Acceptance Audit — Limitations

## Acceptance blockers

- **T03–T07:** Local contract and adapter tests exercise mocked provider responses. No live API check was run, so current provider availability, authenticated SerpApi behavior, actual metadata resolution, and India-source discovery remain unverified.
- **T23:** Reviewer decisions are implemented as an in-memory workflow. The standalone server does not install trusted authentication middleware; the route tests provide synthetic middleware. Audit history is lost on restart. Do not use this as a durable or operational reviewer system until authentication and persistent append-only audit storage are reviewed and integrated.

## Technical and evidence limits

- **T22:** Access status and storage permission are determined from declared metadata and recognized license strings. The implementation does not legally verify publisher terms, resolve ambiguous licenses, or independently confirm current access rights.
- **T13:** Prompt-injection detection is heuristic. It flags known instruction-like patterns but cannot guarantee detection of novel or obfuscated content.
- **T14:** URL validation uses fixed contract destinations and rejects tested private/local destinations and unsafe redirects. It does not pin DNS answers. Network-level egress allowlists are still advisable.
- **T19:** Repository tests check policy and the absence of the tested production write/approval routes. They do not audit external deployment infrastructure, databases, or cloud permissions.
- **T20–T21:** Replay and concurrency tests run in-process. They do not establish behavior across multiple processes, distributed workers, or external persistence.
- **T15–T16:** Extraction and contradiction checks are conservative and pattern-based. They do not provide general NLP, statistical synthesis, clinical interpretation, or risk-of-bias assessment.
- **T17–T18:** Routing has been tested against the supplied synthetic contexts. It is not a general clinical triage or advice system.
- **T24:** Redaction handles recognized credential patterns, secret field names, and configured sensitive environment values. Arbitrary secret-looking text without a recognizable pattern cannot be guaranteed to be detected. The tagged `.env` file was not opened; it is ignored and no environment/private-key path is tracked.
- **Official study PDF:** The file is present and its manifest hash matches, but no PDF text-extraction tool was available in the environment. The PDF’s body text was not independently reviewed in this audit.
- **Live validation:** No public or authenticated external API was called. Mocked tests are not represented as live-provider evidence.

## Acceptance-matrix status

The supplied acceptance matrix was not modified. T01–T24 continue to show `not_run` in that official file. The statuses in `FINAL_ACCEPTANCE_RESULTS.json` are local audit assessments only.

## Safety status

No production systems, production databases, real patient data, or production credentials were accessed. No production writes, production approvals, or clinical recommendations were created. No push or merge was performed.
