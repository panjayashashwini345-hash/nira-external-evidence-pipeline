# NIRA external evidence sandbox
Internal R&D only. No production credentials, real users, or approved clinical claims. The context contract is proposed, not exported from NIRA. All mock identifiers and text are fictional. Real reference seeds are bibliographic pointers, not approved evidence.

## Run
Python 3.10+; standard library only for supplied probes.
`python tools/offline_check.py`
Optional live smoke: export SERPAPI_KEY via your shell secret mechanism, then `NIRA_LIVE_PROBE=YES python tools/live_probe.py`. The probe uses one fixed public query and two SerpApi calls; it checks JSON reception only, not end-to-end extraction or claim validity. No automatic retries. Do not use real context in this probe.

## Build assignment
Read the PDF. Implement provider adapters, extraction, identity resolution, claim matching, quarantine and review in a separate repository/branch and isolated storage. Use the JSON input and fixtures as contracts, not as clinical truth. Add actual sanitized provider response fixtures after live testing. Implement all acceptance tests and attach logs, redacted response hashes, costs and review decisions. Do not deploy or connect production systems.

## Files
inputs: 8 synthetic contexts, query suite, 3 real bibliography seeds.
contracts: provider endpoint specifications, policy, proposed evidence record.
fixtures: 9 identity/failure scenarios and 3 extraction scenarios.
tests: 24 acceptance criteria (all initially not run).
tools: offline demonstrator and optional live metadata probe. Neither is production code.
