#!/usr/bin/env python3
"""Night Watch local test driver; no external packages. Python 3.10+."""
import argparse, concurrent.futures as cf, copy, json, pathlib, time, urllib.request, urllib.error, uuid, sys, threading
P=pathlib.Path(__file__).parent
LEVELS={'easy':0,'medium':1,'hard':2,'extreme':3}
CORE=('decision','reason_codes','matched_rules','actions')

def same(a,b):
 if type(a)!=type(b):return False
 if isinstance(a,dict):return a.keys()==b.keys() and all(same(a[k],b[k]) for k in a)
 if isinstance(a,list):return len(a)==len(b) and all(same(x,y) for x,y in zip(a,b))
 return a==b

def http(base,path,raw=None,timeout=8):
 start=time.monotonic();status=None;body=None;err=None
 try:
  req=urllib.request.Request(base+path,data=raw,headers={'Content-Type':'application/json','Accept':'application/json'},method='POST' if raw is not None else 'GET')
  try:
   with urllib.request.urlopen(req,timeout=timeout) as r:status=r.status;data=r.read()
  except urllib.error.HTTPError as e:status=e.code;data=e.read()
  try:body=json.loads(data)
  except Exception:err='response is not JSON: '+repr(data[:200])
 except Exception as e:err=f'{type(e).__name__}: {e}'
 return status,body,time.monotonic()-start,err

def compare(d,status,body,elapsed,error,previous):
 expected=d['body']; failures=[]; checks=0
 def check(label,ok,want,got):
  nonlocal checks
  checks+=1
  if not ok:failures.append(dict(field=label,expected=want,actual=got))
 check('HTTP status',status==d['status'],d['status'],status)
 check('response within 8 seconds',elapsed<8, '<8 seconds',round(elapsed,3))
 if error:failures.append(dict(field='transport/JSON',expected='valid JSON response',actual=error))
 if not isinstance(body,dict):body={}
 if d['status']!=200:
  check('error',same(body.get('error'),expected['error']),expected['error'],body.get('error'));return checks,failures
 for key in CORE:
  check(key,key in body and same(body[key],expected[key]),expected[key],body.get(key,'<absent>'))
 if 'balance_after' in expected:
  check('balance_after','balance_after' in body and same(body['balance_after'],expected['balance_after']),expected['balance_after'],body.get('balance_after','<absent>'))
  check('explanation presence',isinstance(body.get('explanation'),str) and bool(body['explanation'].strip()),'nonempty string',body.get('explanation'))
 else:check('balance_after (non-money)',body.get('balance_after') is None,None,body.get('balance_after'))
 ef=expected.get('facts',{});af=body.get('facts',{})
 check('facts object',isinstance(af,dict),'JSON object or omitted when empty',af if not isinstance(af,dict) else 'object')
 if not isinstance(af,dict):af={}
 for key,val in ef.items():check('facts.'+key,key in af and same(af[key],val),val,af.get(key,'<absent>'))
 # Unknown fact names are not graded; flag extra known facts and event.* fields.
 extra=[k for k in af if k not in ef and (k in KNOWN or k.startswith('event.'))]
 check('unexpected known facts',not extra,[],extra)
 if previous is not None:check('exact duplicate status/body',status==previous[0] and same(body,previous[1]),{'status':previous[0],'body':previous[1]},{'status':status,'body':body})
 return checks,failures

def run_night(path,base,stagger,runid):
 n=json.loads(path.read_text(encoding='utf-8'));ds=copy.deepcopy(n['deliveries']); sessions={};cache={};total=0;failed=0;bad=0;errors=[];times=[]
 # Keep account / customer / payee IDs fixed, but every execution gets fresh session IDs.
 for d in ds:
  e=d.get('event')
  if e:
   old=e['session_id'];e['session_id']=sessions.setdefault(old,old+'-'+runid)
 def send(d):
  if d.get('delay_before_s'):time.sleep(d['delay_before_s'])
  raw=d['raw'].encode('utf-8') if 'raw' in d else json.dumps(d['event'],ensure_ascii=False).encode('utf-8')
  return http(base,'/decide',raw)
 def record(d,result):
  nonlocal total,failed,bad
  status,body,elapsed,error=result; times.append(elapsed)
  e=d.get('event',{});key=(e.get('session_id'),e.get('seq'));payload=json.dumps(e,sort_keys=True,ensure_ascii=False)
  prev=cache.get(key);previous=prev[:2] if prev and prev[2]==payload and d['status']==200 else None
  checks,failures=compare(d,status,body,elapsed,error,previous);total+=checks;failed+=len(failures)
  if d['status']==200 and key not in cache:cache[key]=(status,body,payload)
  if failures:
   bad+=1;errors.append(dict(seq=e.get('seq'),type=e.get('type','RAW'),wave=d.get('wave'),failures=failures,event=e if e else d.get('raw')))
 i=0
 while i<len(ds):
  d=ds[i];wave=d.get('wave','seq');block=d.get('block')
  if wave in ('ooo','rush','gap') and block is not None:
   group=[]
   while i<len(ds) and ds[i].get('block')==block and ds[i].get('wave')==wave:group.append(ds[i]);i+=1
   order=n['waves'][block].get('order',[]);byseq={}
   for x in group:byseq.setdefault(x['event']['seq'],[]).append(x)
   ordered=[byseq[s].pop(0) for s in order if byseq.get(s)]
   if len(ordered)!=len(group):raise ValueError(f'{path}: malformed wave {block}')
   with cf.ThreadPoolExecutor(max_workers=len(group)) as pool:
    jobs=[]
    for x in ordered:
     jobs.append((x,pool.submit(send,x)))
     if stagger:time.sleep(stagger)
    for x,f in jobs:record(x,f.result())
  else:record(d,send(d));i+=1
 return dict(night=n['night'],level=n.get('level','easy'),deliveries=len(ds),checks=total,failed_checks=failed,failed_deliveries=bad,max_seconds=round(max(times,default=0),3),errors=errors)

def health(base,seconds):
 start=time.monotonic()
 while True:
  status,body,_,_=http(base,'/health',timeout=min(8,max(1,seconds)))
  if status==200 and isinstance(body,dict) and body.get('status')=='ok':return True
  if time.monotonic()-start>=seconds:return False
  time.sleep(1)

def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('base_url');p.add_argument('--level',choices=['all','easy','medium','hard','extreme'],default='all');p.add_argument('--match',default='',help='case filename substring');p.add_argument('--parallel',type=int,default=1,help='simultaneous nights (try 4 or 6)');p.add_argument('--stagger-ms',type=float,default=2);p.add_argument('--health-wait',type=int,default=90);p.add_argument('--report',default='report.json');args=p.parse_args()
 if args.parallel<1 or not 0<=args.stagger_ms<=100:p.error('parallel must be positive and stagger between 0 and 100 ms')
 base=args.base_url.rstrip('/');paths=[]
 for f in sorted((P/'cases').glob('*.json')):
  level=json.loads(f.read_text(encoding='utf-8')).get('level','easy')
  if (args.level=='all' or args.level==level) and args.match.lower() in f.name.lower():paths.append(f)
 if not paths:p.error('No matching cases')
 print(f'Checking /health at {base}; {len(paths)} nights selected',flush=True)
 if not health(base,args.health_wait):print('FAIL /health');return 2
 runid=uuid.uuid4().hex[:12];results=[]
 with cf.ThreadPoolExecutor(max_workers=args.parallel) as pool:
  futures=[pool.submit(run_night,f,base,args.stagger_ms/1000,runid) for f in paths]
  for fut in cf.as_completed(futures):
   r=fut.result();results.append(r);print(f'{"PASS" if not r["failed_deliveries"] else "FAIL"} {r["night"]}: {r["deliveries"]-r["failed_deliveries"]}/{r["deliveries"]} deliveries, {r["failed_checks"]} failed checks, max {r["max_seconds"]}s',flush=True)
   for e in r['errors'][:2]:
    for issue in e['failures'][:3]:print('  seq',e['seq'],issue['field'],'expected',repr(issue['expected'])[:160],'got',repr(issue['actual'])[:160],flush=True)
 results.sort(key=lambda x:x['night']);checks=sum(r['checks'] for r in results);failed=sum(r['failed_checks'] for r in results);deliveries=sum(r['deliveries'] for r in results);bad=sum(r['failed_deliveries'] for r in results)
 report=dict(nights=len(results),deliveries=deliveries,failed_deliveries=bad,checks=checks,failed_checks=failed,results=results)
 pathlib.Path(args.report).write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8');print(f'\nTotal: {deliveries-bad}/{deliveries} deliveries passed; {failed} failed checks. Report: {args.report}')
 return int(bad>0)
# Static union of documented keys populated from fixtures; no import of fixture oracle.
KNOWN=set()
for p in (P/'cases').glob('*.json'):
 for d in json.loads(p.read_text(encoding='utf-8'))['deliveries']:KNOWN.update(d['body'].get('facts',{}))
if __name__=='__main__':sys.exit(main())
