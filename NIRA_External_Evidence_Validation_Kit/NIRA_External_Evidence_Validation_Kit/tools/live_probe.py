"""Opt-in read-only metadata smoke test. No patient context, no arbitrary URLs."""
import os, json, urllib.request, urllib.parse, time, pathlib
R=pathlib.Path(__file__).resolve().parents[1]
def request(url,params):
    req=urllib.request.Request(url+'?'+urllib.parse.urlencode(params),headers={'User-Agent':'NIRA-internal-validation/0.1'})
    with urllib.request.urlopen(req,timeout=15) as response:
        raw=response.read(2000001)
        if len(raw)>2000000: raise ValueError('response cap')
        return raw
def main():
    if os.getenv('NIRA_LIVE_PROBE')!='YES': raise SystemExit('Set NIRA_LIVE_PROBE=YES to opt in to outbound requests')
    key=os.getenv('SERPAPI_KEY'); q='PRACT-India acne care modified Delphi consensus'
    tasks=[('pubmed','https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi',{'db':'pubmed','term':'40868038[uid]','retmode':'json'}),('europe_pmc','https://www.ebi.ac.uk/europepmc/webservices/rest/search',{'query':'EXT_ID:40868038 AND SRC:MED','format':'json','resultType':'core'}),('crossref','https://api.crossref.org/works/10.3390/antibiotics14080844',{})]
    if key:
        for engine in ('google','google_scholar'):
            tasks.append((engine,'https://serpapi.com/search.json',{'engine':engine,'q':q,'api_key':key}))
    else: print('SerpApi skipped: no SERPAPI_KEY')
    out=[]
    for name,url,p in tasks:
        try:
            raw=request(url,p); data=json.loads(raw)
            if data.get('error'): raise ValueError('provider error')
            out.append({'provider':name,'status':'json_received','top_level_keys':sorted(data)})
        except Exception as e: out.append({'provider':name,'status':'failed','error_type':type(e).__name__})
        time.sleep(1)
    print(json.dumps(out,indent=2))
    if any(x['status']=='failed' for x in out): raise SystemExit(1)
if __name__=='__main__': main()
