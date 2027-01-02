#!/usr/bin/env python3
# list-all.py <his ouro-pr.sh> <main's ouro-pr.sh> <output folder> [how many]: asks both versions about every entry of claims-all.json (gather.py) and prints
# every group, free and closed too, so that the sum is the whole number. What differs is asked again with both, one right after the other. Goes on where it
# stopped. Reads only.
import subprocess,json,os,sys,collections,datetime as D,threading
from concurrent.futures import ThreadPoolExecutor as Pool
his,main,O=sys.argv[1:4]; W='/tmp/ouro-waits-gxTw/'; ks=json.load(open(W+'claims-all.json')); ks=ks[::max(1,len(ks)//int(sys.argv[4]))][:int(sys.argv[4])] if len(sys.argv)>4 else ks
ks.sort(key=lambda k:not k[3]); os.makedirs(O,exist_ok=True); F=O+'/answers.jsonl'; done={}; lock=threading.Lock()
if os.path.exists(F):
    for l in open(F): x=json.loads(l); done[(x[0],x[1])]=x
def status(v,r,n):
    for t in range(2):
        x=subprocess.run(['bash',v,'status','https://github.com/ourostack/%s/issues/%s'%(r,n),'--claim'],capture_output=True,text=True,env={**os.environ,'OURO_PR_MAIN':'1'}); l=x.stdout.strip().split('\n')[-1]
        if x.returncode==0 and l: return l
    return 'unread '+x.stderr.strip().split('\n')[-1][:150]
# Every agent of ours shares one allowance, so this waits while less than 5,000 reads are left.
gate=threading.Lock(); seen=[0]
def room():
    import time
    with gate:
        seen[0]+=1
        if seen[0]%20!=1: return
        while True:
            x=subprocess.run(['gh','api','rate_limit','--jq','.resources.core.remaining'],capture_output=True,text=True).stdout.strip()
            if x.isdigit() and int(x)>=5000: return
            time.sleep(120)
def one(k):
    r,n,where,claim,upd=k
    if (r,n) in done: return
    room(); a,b=status(main,r,n),status(his,r,n)
    if a.split()[0]!=b.split()[0]: a,b=status(main,r,n),status(his,r,n)
    with lock:
        done[(r,n)]=[r,n,where,claim,upd,a,b]; open(F,'a').write(json.dumps(done[(r,n)])+'\n')
        if a.split()[0] not in('free','lapsed','closed') and b.split()[0] in('free','offered') : print('LIST TURNS FREE %s#%s main: %s | his: %s'%(r,n,a[:160],b[:160]),flush=True)
start=D.datetime.now(D.timezone.utc).isoformat()[:16]+'Z'
# Two at a time, since this Mac's workers need the room.
with Pool(2) as p: list(p.map(one,ks))
open(O+'/done','w').write('')
c=collections.Counter(); diff=[]
for k in ks:
    x=done[(k[0],k[1])]; g=x[5].split()[0]+' -> '+x[6].split()[0]; c[g]+=1
    if x[5].split()[0]!=x[6].split()[0] or 'unread' in g: diff.append(x)
print('LIST read from',start,'to',D.datetime.now(D.timezone.utc).isoformat()[:16]+'Z:',len(ks),'asked about with both versions, sum of the groups',sum(c.values()))
for g,n in c.most_common(): print('LIST  ',g,n)
for x in diff: print('LIST DIFFERS %s#%s (%s) main: %s\n             his:  %s'%(x[0],x[1],x[2],x[5][:220],x[6][:220]))
