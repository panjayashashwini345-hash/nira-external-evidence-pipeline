import json, pathlib
R=pathlib.Path(__file__).resolve().parents[1]
def load(p): return json.loads((R/p).read_text())
def classify(f):
    r=f['records']
    if f.get('error'): return 'provider_unavailable'
    if any(x.get('retracted') for x in r): return 'blocked_retracted'
    if any(x.get('injection_flag') for x in r): return 'blocked_untrusted_content'
    if not r or not any(x.get('doi') or x.get('pmid') for x in r): return 'insufficient_evidence'
    for k in ('doi','pmid','title','year'):
        if len({str(x[k]).lower().strip() for x in r if x.get(k)})>1: return 'identity_conflict'
    if len({x['provider'] for x in r})<2: return 'identity_unconfirmed'
    return 'identity_matched_quarantine'
if __name__=='__main__':
    cases=load('fixtures/identity_cases.json')
    for f in cases:
        actual=classify(f); assert actual==f['expected'], (f['fixture_id'],actual)
    for c in load('inputs/synthetic_contexts.json'):
        assert c['synthetic'] and not c['approved_evidence_ids']
    print(f'{len(cases)} synthetic identity fixtures passed; no live APIs or scientific validation performed.')
