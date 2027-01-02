#!/usr/bin/env node
// Live claims that a reader could call free: runs the whole claim tool, the PR clock and Desk's issue poll on a pretend GitHub, and compares each with
// what was agreed for ouro-gone-workers-1. Reads and writes nothing on GitHub.
//   node live-claims.mjs <checkout of ourostack/.github> <checkout of ourostack/desk>
// PASS, and exit 0, only when all 33 are right in all three: the 25 agreed cases, x1 to x5 and y1 to y3, each with its claim in a comment and in git,
// so 66 lines. New shapes are printed apart and don't count until we agree they do. "the pretend gh wasn't ready for" is a gap in this script. WHY=1 says what Desk couldn't tell.
// Times are minutes since the claim. It puts one file beside Desk's tests, whose pretend GitHub it uses, and takes it away again.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [tools, deskAt] = process.argv.slice(2).map((p) => resolve(p));
if (!tools || !deskAt) { console.error("node live-claims.mjs <checkout of ourostack/.github> <checkout of ourostack/desk>"); process.exit(2); }
const tmp = mkdtempSync(join(tmpdir(), "live-claims-")), T = join(deskAt, "tests/desk/mcp/__tests__/runtime"), world = join(T, `zz-live-claims-${process.pid}.mjs`);
process.on("exit", () => { rmSync(world, { force: true }); rmSync(tmp, { recursive: true, force: true }); });
writeFileSync(world, readFileSync(join(T, "drains.test.js"), "utf8").replace(/^import \{ test \} from "node:test"$/m, "const test = () => {}") + "\nexport { peerWorld, NOW, isoAt, owner, claimPost, shaOf }\n");
const Z = await import(pathToFileURL(world)), C = await import(pathToFileURL(join(tools, "tools/pr-clock/red-owner.mjs")));
writeFileSync(join(tmp, "gh"), "#!/usr/bin/env node\n// A pretend `gh` for the claim tool, answering from $WORLD. Reads only. What it doesn't know fails loudly.\nconst { readFileSync } = require(\"node:fs\"); const { execFileSync } = require(\"node:child_process\");\nconst a = process.argv.slice(2), W = JSON.parse(readFileSync(process.env.WORLD, \"utf8\"));\nconst jqAt = a.indexOf(\"--jq\"), jq = jqAt >= 0 ? a[jqAt + 1] : \".\";\nconst fail = (m, c = 1) => { require(\"node:fs\").appendFileSync(process.env.WORLD + \".unknown\", a.slice(0, 3).join(\" \").slice(0, 160) + \"\\n\"); console.error(m); process.exit(c); };\nconst out = (v) => { process.stdout.write(execFileSync(\"jq\", [\"-r\", jq], { input: JSON.stringify(v), maxBuffer: 1e8 })); process.exit(0); };\nif (a[0] !== \"api\") { console.error(\"no such thing\"); process.exit(1); }\nlet p = a.slice(1).find((x, i, l) => !x.startsWith(\"-\") && ![\"--method\", \"-f\", \"-F\", \"--jq\", \"-H\"].includes(l[i - 1]));\nconst f = {}; a.forEach((x, i) => { if ((x === \"-f\" || x === \"-F\") && a[i + 1]) { const [k, ...v] = a[i + 1].split(\"=\"); f[k] = v.join(\"=\"); } });\nif (p === \"graphql\" && !f.id && /^query\\{nodes\\(ids:\\[/.test(f.query ?? \"\")) { // the edits of several comments at once\n  const ids = JSON.parse(/ids:(\\[[^\\]]*\\])/.exec(f.query)[1]), name = /(\\w+):userContentEdits/.exec(f.query)?.[1] ?? \"userContentEdits\";\n  out({ data: { nodes: ids.map((id) => { const c = W.comments.find((x) => x.node_id === id); return c ? { id, body: c.body, createdAt: c.created_at, updatedAt: c.updated_at, authorAssociation: \"MEMBER\", author: { login: c.user.login }, [name]: { totalCount: c.edits.length, nodes: c.edits.toReversed() } } : null; }) } });\n}\nif (p === \"graphql\") { const c = W.comments.find((x) => x.node_id === f.id); if (!c) fail(\"no node\"); out({ data: { node: { body: c.body, createdAt: c.created_at, updatedAt: c.updated_at, authorAssociation: \"MEMBER\", author: { login: c.user.login }, claimEdits: { totalCount: c.edits.length, nodes: c.edits.toReversed() } } } }); }\nconst u = new URL(\"https://x/\" + p); const q = (k) => f[k] ?? u.searchParams.get(k); p = u.pathname.slice(1).replace(`repos/${W.repo}`, \"\");\nif (q(\"page\") && Number(q(\"page\")) > 1) out([]);\nif (p === \"\") out({ default_branch: \"main\" });\nif (p === \"/issues/7\") out({ state: \"open\", number: 7 });\nif (p === \"/issues/7/comments\") out(W.comments);\nif (/^\\/issues\\/comments\\//.test(p)) out(W.comments.find((c) => String(c.id) === p.split(\"/\").pop()));\nif (p === \"/git/ref/ouro-claims/7\") { if (!W.commits.length) { console.error(\"gh: Not Found (HTTP 404)\"); process.exit(1); } out({ object: { sha: W.commits[0].sha } }); }\nif (p === \"/commits\") out(W.commits);\nif (p === \"/pulls\") out(W.pulls.filter((x) => x.state === q(\"state\")));\nif (/^\\/pulls\\/\\d+$/.test(p)) out(W.pulls.find((x) => x.number === Number(p.split(\"/\").pop())));\nif (p === \"/activity\") { const r = W.activity[q(\"ref\").replace(\"refs/heads/\", \"\")]; out(r ?? []); }\nif (/^\\/collaborators\\//.test(p)) out({ permission: \"write\" });\nfail(\"unknown: \" + p);\n"); chmodSync(join(tmp, "gh"), 0o755);
const repo=Z.owner.repo, iso=(m)=>Z.isoAt(m).replace(".000Z","Z"), MARK="\n\n<!-- ouro-claim: peer -->", claim="Claimed by peer: building this now."+MARK;
// times are minutes since the claim. What a world has is what GitHub would say at `now`.
function build(k){const cs=[{at:0,body:claim+(k.note??""),edits:k.noteEdits?.map(([at,t])=>({at,body:claim+t}))},...(k.comments??[])].map((c,i)=>{const all=[{at:c.at,body:c.body},...(c.edits??[])],n=all.at(-1);
  return {id:71+i,node_id:"C_"+(71+i),body:n.body,created_at:iso(c.at),updated_at:iso(n.at),html_url:`https://github.com/${repo}/issues/7#issuecomment-${71+i}`,author_association:"MEMBER",user:{login:"maintainer"},edits:all.length>1?all.map((x)=>({diff:x.body,editedAt:iso(x.at)})):[]}});
 const pulls=(k.pulls??[]).map((p)=>({number:p.n,state:p.closed!==undefined?"closed":"open",html_url:`https://github.com/${repo}/pull/${p.n}`,body:p.body??"Fixes #7",created_at:iso(p.opened??0),updated_at:iso(p.closed??k.now),closed_at:p.closed!==undefined?iso(p.closed):null,head:{ref:p.branch,repo:{full_name:repo}}}));
 const activity=Object.fromEntries(Object.entries(k.pushes??{}).map(([b,l])=>[b,l.map((x)=>({timestamp:iso(Math.abs(x)),activity_type:x<0?"branch_deletion":"push",actor:{login:"maintainer"}})).sort((a,b)=>b.timestamp.localeCompare(a.timestamp))]));
 if(!k.git)return {repo,comments:cs,commits:[],pulls,activity};
 // the claim and its later texts as commits, the way `gh ouro-pr claim` keeps them
 const texts=[[0,k.note??""],...(k.noteEdits??[])],raw=texts.map(([at,t],i)=>({id:i+1,body:i?`ouro-claim says ${Z.shaOf(1)}\n${claim}${t}`:claim+t,created_at:iso(at),user:{login:"maintainer"}}));
 return {repo,comments:cs.slice(1),raw,commits:raw.map((c)=>({sha:Z.shaOf(c.id),author:{login:"maintainer"},commit:{message:c.body,author:{name:"m"},committer:{date:c.created_at}}})).reverse(),pulls,activity}}
let worlds=0;async function tool(k,w){const f=join(tmp,`world-${worlds++}.json`);writeFileSync(f,JSON.stringify(w));const r=await new Promise((done)=>execFile("bash",[join(tools,"tools/ouro-pr/ouro-pr.sh"),"status",`https://github.com/${repo}/issues/7`,"--claim"],{encoding:"utf8",env:{...process.env,PATH:tmp+":"+process.env.PATH,WORLD:f,OURO_PR_MAIN:"1",OURO_PR_CLAIMS_GIT:"/nonexistent",OURO_PR_NOW:String((Z.NOW+k.now*6e4)/1000)},timeout:120000},(error,stdout,stderr)=>done({stdout,stderr:error?.killed?stderr+" stopped after 120 seconds":stderr})).stdin.end());
 if(existsSync(f+".unknown")){const n={};for(const l of readFileSync(f+".unknown","utf8").trim().split("\n"))n[l]=(n[l]??0)+1;for(const [l,t] of Object.entries(n))console.log(`   the pretend gh wasn't ready for (${t} times): ${l}`);rmSync(f+".unknown")}rmSync(f);
 const l=r.stdout.trim().split("\n").at(-1).split(" ")[0];return {claimed:"live",lapsed:"lapsed",free:"free"}[l]??(/is unknown/.test(r.stderr)?"unknown":"ERROR "+r.stderr.slice(-200))}
async function clock(k,w){const gq=(c)=>({body:c.body,createdAt:c.created_at,updatedAt:c.updated_at,authorAssociation:"MEMBER",author:{login:"maintainer"},userContentEdits:{totalCount:c.edits.length,nodes:c.edits.toReversed()}});
 const main={name:"main",repository:{nameWithOwner:repo}};const prs=w.pulls.filter((p)=>p.state==="open").map((p)=>({repository:main.repository,headRepository:main.repository,headRefName:p.head.ref,body:p.body}));
 const run=async(q)=>/issue\(number/.test(q)?{repository:{issue:{number:7,url:"u",body:"b",createdAt:iso(-9),updatedAt:iso(-9),authorAssociation:"MEMBER",author:{login:"maintainer"},userContentEdits:{totalCount:0,nodes:[]},comments:{nodes:w.comments.map(gq)}}}}:{repository:{labelled:{nodes:[{number:7,title:"main is red",labels:{nodes:[]}}]},recent:{nodes:[]}}};
 const rest=async(p)=>{const u=new URL("https://x"+p);if(u.pathname.endsWith("/commits")){if(w.commits.length)return w.commits;throw new Error(`GET ${p}: 404 none`)}if(u.pathname.endsWith("/activity"))return w.activity[u.searchParams.get("ref").replace("refs/heads/","")]??[];if(u.pathname.endsWith("/permission"))return {permission:"write"};if(u.pathname.endsWith("/pulls"))return w.pulls.filter((x)=>x.state===u.searchParams.get("state"));const one=/\/pulls\/(\d+)$/.exec(u.pathname);if(one){const pull=w.pulls.find((x)=>x.number===Number(one[1]));if(pull)return pull;throw new Error(`GET ${p}: 404 none`)}throw new Error("clock asks "+p)};
 const log=[];await C.findOwners([main],prs,new Date(Z.NOW+k.now*6e4).toISOString(),run,rest,(m)=>log.push(m));const who=String(main.who);if(log.length)console.log("   the PR clock could not read something, or this script has no answer for it:",log.join("; ").slice(0,200));
 return /`peer` has it/.test(who)?"live":/Nobody has it/.test(who)?"lapsed":/peer/.test(who)?"unknown":"? "+who.slice(0,160)}
async function desk(k,w){const d=await Z.peerWorld({7:w.comments.map(({edits,...c})=>c)},w.raw?{7:w.raw}:{});d.edits=Object.fromEntries(w.comments.filter((c)=>c.edits.length).map((c)=>[c.node_id,c.edits]));d.pulls=w.pulls.filter((p)=>p.state==="open");d.closed=w.pulls.filter((p)=>p.state==="closed");
 const newest=[iso(0),...w.comments.map((c)=>c.updated_at)].sort().at(-1);for(const i of d.issues)i.updated_at=newest;
 const get=d.api.get;d.api.get=async(route,...r)=>new URL("https://x"+route).pathname===`/repos/${repo}`?{body:{default_branch:"main"}}:get(route,...r);
 d.pushes={get:(ref)=>w.activity[ref.replace("refs/heads/","")]??[]};const a=[...(await d.at(k.now)),...(await d.at(k.now+.02))];const s=d.state();if(a.some(([,why])=>why==="claim lapsed"))return "lapsed";const p=s.seen[7]?.peer;if(p&&Math.abs((p.due-Z.NOW)/6e4-k.now-60)<.1)return "unknown";if(s.lastErrorCode){if(process.env.WHY)console.log("   desk:",s.lastErrorCode,s.lastError);return "unknown"}return "live"}
const P=(n,branch,x={})=>({n,branch,...x}), link=(b)=>`\n\nBranch: https://github.com/${repo}/tree/${b}`, I="I'm implementing this.";
export const cases=[
 // the pretend GitHub itself: what was right before must be right here too
 {name:"plain: nothing since, 1h59",now:119,want:"live"},{name:"plain: nothing since, 2h01",now:121,want:"lapsed"},
 {name:"plain: an open pull request pushed at 90",now:200,pulls:[P(12,"a")],pushes:{a:[90]},want:"live"},{name:"plain: the same, 2h01 after that push",now:211,pulls:[P(12,"a")],pushes:{a:[90]},want:"lapsed"},
 {name:"plain: a linked branch pushed at 90",now:200,note:link("a"),pushes:{a:[90]},want:"live"},{name:"plain: an open pull request pushed only when it was too late",now:200,pulls:[P(12,"a")],pushes:{a:[150]},want:"lapsed"},
 // a) a pull request that has closed since
 {name:"a1: pushed at 90, closed at 100, nothing after",now:200,pulls:[P(12,"a",{closed:100})],pushes:{a:[90]},want:"live"},
 {name:"a2: the same, and the branch is deleted",now:200,pulls:[P(12,"a",{closed:100})],pushes:{a:[90,-101]},want:"live"},
 {name:"a3: closed one pushed at 90, its successor pushed at 180",now:250,pulls:[P(12,"a",{closed:100}),P(13,"b",{opened:170})],pushes:{a:[90],b:[180]},want:"live"},
 {name:"a4: three in a row, each bridges the next",now:390,pulls:[P(12,"a",{closed:110}),P(13,"b",{opened:150,closed:215}),P(14,"c",{opened:300})],pushes:{a:[100],b:[200],c:[300]},want:"live"},
 {name:"a5: closed one pushed at 90, 2h01 after that",now:211,pulls:[P(12,"a",{closed:100})],pushes:{a:[90]},want:"lapsed"},
 {name:"a6: it closed before the claim",now:200,pulls:[P(12,"a",{opened:-90,closed:-5})],pushes:{a:[-0]},want:"lapsed"},
 {name:"a7: closed, and pushed only when it was too late",now:200,pulls:[P(12,"a",{closed:160})],pushes:{a:[150]},want:"lapsed"},
 {name:"a8: a closed one that names another issue",now:200,pulls:[P(12,"a",{closed:100,body:"Fixes #8"})],pushes:{a:[90]},want:"lapsed"},
 // b) a branch that was replaced
 {name:"b1: the note's branch a (pushed 110) replaced by b at 115 (pushed 200)",now:300,note:link("a"),noteEdits:[[115,link("b")]],pushes:{a:[110],b:[200]},want:"live"},
 {name:"b2: the same, nothing pushed to b yet",now:200,note:link("a"),noteEdits:[[115,link("b")]],pushes:{a:[110]},want:"live"},
 {name:"b3: a second comment links b, a was pushed before",now:300,note:link("a"),comments:[{at:115,body:"Now on"+link("b")}],pushes:{a:[110],b:[200]},want:"live"},
 {name:"b4: replaced, and a is deleted",now:300,note:link("a"),noteEdits:[[115,link("b")]],pushes:{a:[110,-116],b:[200]},want:"live"},
 {name:"b5: b is pushed only when the claim had run out",now:300,note:link("a"),noteEdits:[[115,link("b")]],pushes:{a:[30],b:[200]},want:"lapsed"},
 {name:"b6: a linked branch became a pull request from another branch",now:300,note:link("a"),pulls:[P(13,"b",{opened:190})],pushes:{a:[110],b:[200]},want:"live"},
 // c) words edited away
 {name:"c1: the link to a taken out at 115, nothing else",now:200,note:link("a"),noteEdits:[[115,""]],pushes:{a:[110]},want:"live"},
 {name:"c2: a comment's link taken out, a pull request pushed at 200",now:300,comments:[{at:20,body:"On"+link("a"),edits:[{at:115,body:"See the pull request."}]}],pulls:[P(13,"b",{opened:190})],pushes:{a:[110],b:[200]},want:"live"},
 {name:"c3: 'I'm implementing this' at 100, edited at 115, pushed at 200 (only Desk counts the words)",now:300,comments:[{at:100,body:I,edits:[{at:115,body:"Moved to the pull request."}]}],pulls:[P(13,"b",{opened:190})],pushes:{b:[200]},want:"lapsed",desk:"live"},
 {name:"c4: the same words, never edited",now:300,comments:[{at:100,body:I}],pulls:[P(13,"b",{opened:190})],pushes:{b:[200]},want:"lapsed",desk:"live"},
 {name:"c5: those words first written in an edit at 150, too late",now:200,comments:[{at:100,body:"Hm.",edits:[{at:150,body:I}]}],want:"lapsed"},
];
// The same faults in other shapes, so that a fix for only the 25 shows.
const more=[
 {name:"x1: replaced twice, each branch pushed while the claim stood",now:440,note:link("a"),noteEdits:[[115,link("b")],[225,link("c")]],pushes:{a:[110],b:[220],c:[330]},want:"live"},
 {name:"x2: the link is taken out only after the claim's first two hours, which its push had lengthened",now:200,note:link("a"),noteEdits:[[150,""]],pushes:{a:[110]},want:"live"},
 {name:"x3: the link stands in the first claim, which was renewed at 100",now:300,note:link("a"),comments:[{at:100,body:claim}],pushes:{a:[200]},want:"live"},
 {name:"x4: a closed pull request's branch is pushed again after it closed, for something else",now:250,pulls:[P(12,"a",{closed:100})],pushes:{a:[90,190]},want:"lapsed"},
 {name:"x5: the link moved out of the claim into a comment",now:300,note:link("a"),noteEdits:[[60,""]],comments:[{at:61,body:"On"+link("a")}],pushes:{a:[110,200]},want:"live"},
];
// More shapes, of which the first three count: what a claim said earlier kept it, and the page no longer says it. iso and day count from the claim too.
const day=(m)=>iso(m).slice(0,16)+"Z",wait=(what,to)=>`\n\nWaiting for ${what}\nLook again by: ${day(to)}`;
const trial=[
 {name:"y1: a pull request stopped naming the issue at 115, and was pushed at 110",now:200,pulls:[P(12,"a",{body:"Part of something else"})],pushes:{a:[110]},note:"\n\nPull request: https://github.com/"+repo+"/pull/12",want:"live"},
 {name:"y2: a comment that linked a is rewritten twice before the push that it kept the claim for",now:200,comments:[{at:20,body:"On"+link("a"),edits:[{at:50,body:"Still on"+link("a")},{at:115,body:"Done with it."}]}],pushes:{a:[110]},want:"live"},
 {name:"y3: the link is put in by an edit, and taken out by the next one",now:200,noteEdits:[[40,link("a")],[115,""]],pushes:{a:[110]},want:"live"},
 {name:"z1: a pull request the claim never named stopped naming the issue at 115, and was pushed at 110 (only GitHub's timeline still links them)",now:200,pulls:[P(12,"a",{body:"Part of something else"})],pushes:{a:[110]},want:"live"},
 {name:"y4: the link is put in only after the claim ran out, to a branch pushed while it stood",now:200,noteEdits:[[130,link("a")]],pushes:{a:[90]},want:"live"},
 {name:"y5: a link that stood before the claim was made, edited out since",now:200,comments:[{at:-30,body:"On"+link("a"),edits:[{at:115,body:"Gone."}]}],pushes:{a:[110]},want:"lapsed"},
].map((k)=>({...k,trial:!/^y[1-3]:/.test(k.name)}));
cases.push(...more,...trial);cases.push(...cases.map((k)=>({...k,name:k.name.replace(":"," in git:"),git:true})));
const count={gate:[0,0,0],trial:[0,0,0]},began=Date.now(),worldsOf=cases.map(build),toolSaid=[];
let next=0;const tools6=Promise.all(Array.from({length:6},async()=>{while(next<cases.length){const i=next++;toolSaid[i]=await tool(cases[i],worldsOf[i])}}));await tools6;const toolTook=Date.now()-began;
for(const [i,k] of cases.entries()){const w=worldsOf[i],g={tool:toolSaid[i],clock:await clock(k,w),desk:await desk(k,w)},e={tool:k.want,clock:k.want,desk:k.desk??k.want};
 const bad=Object.keys(g).filter((r)=>g[r]!==e[r]),c=count[k.trial?"trial":"gate"];c[0]++;c[1]+=bad.length>0;c[2]+=bad.some((r)=>e[r]==="live"&&["lapsed","free"].includes(g[r]));
 console.log((bad.length?"WRONG ":"ok    ")+k.name+" -> "+k.want+(bad.length?"   "+bad.map((r)=>`${r}: ${g[r]}`).join(", "):""))}
for(const [n,[all,wrong,free]] of Object.entries(count))console.log(`${n==="gate"?"THE 33, twice each":"new shapes, apart"}: ${all-wrong} of ${all} right, ${free} live claims called free`);
console.log(`seconds: the claim tool ${Math.round(toolTook/1000)}, the other two ${Math.round((Date.now()-began-toolTook)/1000)}`);console.log(count.gate[1]?"FAIL":"PASS");process.exit(count.gate[1]?1:0);
