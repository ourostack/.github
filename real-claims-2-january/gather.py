#!/usr/bin/env python3
# gather.py: every open issue and pull request in the 15 repositories with a claim's or a release's marker, in git or in any comment, however old.
# Writes claims-all.json: [repository, number, where, whether the newest marker is a claim, updatedAt]. Reads only, in pages.
import subprocess,re,json,sys,tempfile,shutil,collections
W='/tmp/ouro-waits-gxTw/'
def sh(*a): return subprocess.run(a,capture_output=True,text=True)
REPOS=['ouroboros','desk','.github','ouro-ui','housesitter','ouro-ui-apple','ouro-ui-android','ouro-ui-windows','poopalz','anyhoo','friends','ouro-md','brand','butler','shepherd']
MARK=re.compile(r'^\s*<!-- ouro-claim(-release)?: \S+ -->\s*$',re.M)
def gql(q,**v):
    for t in range(3):
        g=sh('gh','api','graphql','-f','query='+q,*[x for k,y in v.items() if y is not None for x in (('-F' if isinstance(y,int) else '-f'),'%s=%s'%(k,y))])
        if g.returncode==0: return json.loads(g.stdout)['data']['repository']
    print('NOT READ',v,g.stderr[:100]); return None
Q='query($r:String!,$a:String){repository(owner:"ourostack",name:$r){X(states:OPEN,first:50,after:$a){totalCount pageInfo{endCursor hasNextPage} nodes{number updatedAt comments(last:60){totalCount pageInfo{startCursor} nodes{body}}}}}}'
MORE='query($r:String!,$n:Int!,$b:String){repository(owner:"ourostack",name:$r){issueOrPullRequest(number:$n){... on Issue{comments(last:100,before:$b){pageInfo{hasPreviousPage startCursor} nodes{body}}} ... on PullRequest{comments(last:100,before:$b){pageInfo{hasPreviousPage startCursor} nodes{body}}}}}}'
out=[]; n=collections.Counter(); tmp=tempfile.mkdtemp()
for r in REPOS:
    opn={}; com={}
    for kind in ('issues','pullRequests'):
        after=None; got=0; want=0
        while True:
            d=gql(Q.replace('X(',kind+'('),r=r,a=after)
            if d is None: n['pages not read']+=1; break
            p=d[kind]; want=p['totalCount']; after=p['pageInfo']['endCursor']
            for x in p['nodes']:
                got+=1; opn[str(x['number'])]=x['updatedAt']; c=x['comments']; bodies=[y['body'] for y in c['nodes']]
                if c['totalCount']>len(bodies):
                    n['with over 60 comments']+=1; b=c['pageInfo']['startCursor']
                    while b:
                        e=gql(MORE,r=r,n=x['number'],b=b)
                        if e is None: n['older comments not read']+=1; break
                        e=e['issueOrPullRequest']['comments']; bodies=[y['body'] for y in e['nodes']]+bodies; b=e['pageInfo']['startCursor'] if e['pageInfo']['hasPreviousPage'] else None
                m=[k for t in bodies for k in MARK.findall(t)]
                if m: com[str(x['number'])]=not m[-1]
            if not p['pageInfo']['hasNextPage']: break
        n['open '+kind]+=got
        if abs(got-want)>2: print('COUNT OFF',r,kind,got,'of',want)
    g=tmp+'/'+r; sh('git','init','-q','--bare',g); f=sh('git','--git-dir='+g,'fetch','-q','--filter=blob:none','https://github.com/ourostack/%s.git'%r,'+refs/ouro-claims/*:refs/c/*')
    if f.returncode: print('CLAIMS IN GIT NOT READ',r,f.stderr[:100]); n['git not read']+=1
    git={}
    for k in [x.split('/')[-1] for x in sh('git','--git-dir='+g,'for-each-ref','--format=%(refname)','refs/c').stdout.split()]:
        if k not in opn: n['claims in git on closed ones, left out']+=1; continue
        log=[e for e in sh('git','--git-dir='+g,'log','-40','--format=%x1e%B','refs/c/'+k).stdout.split('\x1e')[1:] if not e.startswith('ouro-claim ')]
        git[k]=not(log and '<!-- ouro-claim-release: ' in log[0])
    for k in sorted({*git,*com},key=int): out.append([r,k,'git' if k in git else 'comment',git.get(k,False) or com.get(k,False),opn[k]])
    print(r,len(opn),'open;',len(git),'in git,',len(com),'in comments',flush=True)
json.dump(out,open(W+'claims-all.json','w')); shutil.rmtree(tmp); n['newest marker is a claim']=sum(x[3] for x in out); n['newest marker is a release']=sum(not x[3] for x in out); print(len(out),'to ask about;',dict(n))
