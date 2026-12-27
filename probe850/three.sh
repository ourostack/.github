git clone -q https://github.com/ourostack/ouro-work-substrate ~/ows && cd ~/ows && git checkout -q "$1"
npm install >/dev/null 2>&1; npm run build >/dev/null 2>&1
printf 'made-up-local-token-0123456789abcdef' > ~/tok
printf 'MAIL_CONTROL_ADMIN_TOKEN=%s\n' "$(cat ~/tok)" > apps/mail-worker/.dev.vars
(npx --yes wrangler@4.170.0 dev --config apps/mail-worker/wrangler.jsonc --local --port 8787 > ~/wr.log 2>&1 &)
for i in $(seq 40); do curl -s localhost:8787/health && break; sleep 2; done; echo
export MAIL_CONTROL_URL=http://127.0.0.1:8787 U=http://127.0.0.1:8787
mc() { echo; echo "\$ mail-control $*"; node tools/mail-control-ax/mail-control.mts "$@" --token-file ~/tok; echo "[exit $?]"; }
AR=$'ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass header.from=example.test; dkim=pass header.d=example.test; spf=pass smtp.mailfrom=example.test\r\n'
mail() { printf '%sFrom: Robin <robin@example.test>\r\nTo: %s\r\nSubject: %s\r\nMessage-ID: <%s@example.test>\r\nDate: Sun, 27 Dec 2026 21:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n' "$AR" "$1" "$2" "$RANDOM" "$3" > ~/m.eml
 echo; echo "mail robin -> $1: $2"; curl -s -w ' [%{http_code}]\n' -X POST "$U/cdn-cgi/handler/email?from=robin@example.test&to=$1" --data-binary @$HOME/m.eml; }
echo "######## A: the key I was told --json prints"
mc mailbox ensure juniper
mc mailbox ensure juniper --json
mail juniper@ouro.bot "Sealed to a lost key" "Nobody can read this"
echo "######## B: the way that works"
mc mailbox ensure maple --json > ~/maple; cut -c1-160 ~/maple
mail maple@ouro.bot "Lunch on Friday?" "Are you free at noon?"
cat > ~/read.cjs <<'J'
const p=require(process.env.HOME+"/ows/packages/work-protocol/dist/index.js"),fs=require("fs");
const j=f=>{const r=fs.readFileSync(process.env.HOME+"/"+f,"utf8");const s=r.slice(r.indexOf("{"),r.lastIndexOf("}")+1);return JSON.parse(JSON.parse(s).generatedPrivateKeys)};
(async()=>{const t=fs.readFileSync(process.env.HOME+"/tok","utf8");const h={authorization:"Bearer "+t};
const show=async(path,keys)=>{const r=await(await fetch(process.env.U+path,{headers:h})).json();console.log(path,"->",(r.messages||[]).length,"messages; policies",(r.senderPolicies||[]).length);for(const m of r.messages||[]){const {encrypted,...rest}=m;console.log(JSON.stringify(rest));try{console.log("  opened:",JSON.stringify(p.decryptMailJson(encrypted,keys[encrypted.keyId])).slice(0,700))}catch(e){console.log("  cannot open:",e.message)}}};
let k={};try{k=j(process.argv[2])}catch(e){console.log(e.message)}
for(const u of process.argv.slice(3))await show(u,k)})();
J
node ~/read.cjs maple /v1/mail/maple/messages /v1/mail/maple/senders/robin@example.test/messages /v1/mail/juniper/messages
curl -s -X PUT -H "Authorization: Bearer $(cat ~/tok)" $U/v1/mail/maple/senders/robin@example.test -d '{"action":"allow","reason":"Sam said Robin is a friend"}'; echo
mail maple@ouro.bot "After you let me in" "Third"
node ~/read.cjs maple /v1/mail/maple/messages /v1/mail/maple/senders/robin@example.test/messages; tail -6 ~/wr.log
echo "######## C: a family member's mail"
mc mailbox ensure maple --owner-email sam@example.test --json > ~/sam; sed 's/BEGIN.*END/.../' ~/sam
mc mailbox ensure maple --owner-email sam@example.test
echo "raw answer:"; curl -s -H "Authorization: Bearer $(cat ~/tok)" $U/v1/mailboxes/ensure -d '{"agentId":"maple","ownerEmail":"sam@example.test"}'; echo
mail sam.maple@ouro.bot "guess at the address" "x"
echo "######## D: a slip while rotating"
mc health
mc mailbox rotate-keys mapel --rotate-mailbox --json | cut -c1-120
mc health
mc mailbox delete mapel
mc mailbox ensure maple --source gmail
mc mailbox rotate-keys maple --rotate-mailbox
mc mailbox rotate-keys maple --rotate-mailbox --json | cut -c1-120
