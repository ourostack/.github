git clone -q https://github.com/ourostack/ouro-work-substrate ~/ows && cd ~/ows && git checkout -q "$1"
npm install >/dev/null 2>&1; npm run build 2>&1 | tail -4
cat apps/mail-worker/wrangler.jsonc
printf 'made-up-local-token-0123456789abcdef' > ~/tok
printf 'MAIL_CONTROL_ADMIN_TOKEN=%s\n' "$(cat ~/tok)" > apps/mail-worker/.dev.vars
(npx --yes wrangler@4.170.0 dev --config apps/mail-worker/wrangler.jsonc --local --port 8787 > ~/wr.log 2>&1 &)
for i in $(seq 40); do curl -s localhost:8787/health && break; sleep 2; done; echo
export U=http://127.0.0.1:8787
mc() { echo; echo "\$ mail-control $*"; node tools/mail-control-ax/mail-control.mts "$@"; echo "[exit $?]"; }
api() { echo; echo "> $*"; curl -s -w '\n[%{http_code}]\n' -H "Authorization: Bearer $(cat ~/tok)" "$@" | head -c 3500; }
echo "######## TASK 1: a mailbox from nothing"
mc health --url $U
mc health --url https://mail.ouro.bot
mc health --url https://mail.ouro.bot --json
mc mailbox ensure juniper
export MAIL_CONTROL_URL=$U
mc mailbox ensure juniper
mc mailbox ensure juniper --token-file ~/missing
echo wrong > ~/bad; mc mailbox ensure juniper --token-file ~/bad
mc mailbox ensure "Juniper Bot" --token-file ~/tok
mc mailbox ensure juniper --token-file ~/tok | tee ~/k1
mc mailbox ensure juniper --token-file ~/tok
mc mailbox ensure Juniper --token-file ~/tok
mc mailbox ensure juniper --owner-email not-an-email --token-file ~/tok
mc mailbox ensure juniper --owner-email sam@example.test --token-file ~/tok | tee ~/k1b
mc mailbox ensure juniper --owner-email sam@example.test --source hey --json --token-file ~/tok
mc mailbox ensure juniper --source gmail --token-file ~/tok
mc mailbox ensure maple --json --token-file ~/tok > ~/k2; cut -c1-300 ~/k2
echo "store? "; mc help mailbox rotate-keys
echo "######## TASK 2: receive, read, let in, reply"
node -e 'console.log(Object.keys(require("./packages/work-protocol/dist/index.js")).join(" "))'
mail() { printf 'From: %s\r\nTo: %s\r\nSubject: %s\r\nMessage-ID: <%s@example.test>\r\nDate: Sun, 27 Dec 2026 21:00:00 +0000\r\n%sContent-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n' "$1" "$2" "$3" "$RANDOM" "$5" "$4" > ~/m.eml
 echo; echo "mail $1 -> $2"; curl -s -w '[%{http_code}]\n' -X POST "$U/cdn-cgi/handler/email?from=$(echo $1|sed 's/.*<//;s/>//')&to=$2" --data-binary @$HOME/m.eml; }
mail "Robin <robin@example.test>" juniper@ouro.bot "Lunch on Friday?" "Are you free at noon?" ""
mail "Robin <robin@example.test>" juniper@ouro.bot "Lunch, signed" "Second one" $'Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.test; dkim=pass header.d=example.test; spf=pass smtp.mailfrom=example.test\r\n'
mail "Robin <robin@example.test>" nobody@ouro.bot "Hello" "x" ""
api $U/v1/mail/juniper/messages
api $U/v1/mail/juniper/senders/robin@example.test/messages
api -X PUT $U/v1/mail/juniper/senders/robin@example.test -d '{"action":"allow","reason":"friend"}'
api -X PUT $U/v1/mail/juniper/senders/robin@example.test -d '{"action":"yes"}'
api -X PUT $U/v1/mail/juniper/senders/robin@example.test -d '{"action":"allow"}'
mail "Robin <robin@example.test>" juniper@ouro.bot "After you let me in" "Third" ""
api $U/v1/mail/juniper/messages
api $U/v1/mail/nosuch/messages
api -X POST $U/v1/outbound/send -d '{}'
api -X POST $U/v1/outbound/send -d '{"agentId":"juniper","from":"juniper@ouro.bot","to":["robin@example.test"],"subject":"Re: Lunch","text":"Noon works."}'
api -X POST $U/v1/mailboxes/ensure -d '{"agentId":"x"}'
api $U/v1/nope
node -e '
const p=require("./packages/work-protocol/dist/index.js"),fs=require("fs");
(async()=>{const t=fs.readFileSync(process.env.HOME+"/tok","utf8");
const r=await (await fetch(process.env.U+"/v1/mail/juniper/messages",{headers:{authorization:"Bearer "+t}})).json();
const raw=fs.readFileSync(process.env.HOME+"/k1","utf8");const i=raw.indexOf("{");console.log("human output keys text:",raw.slice(0,400));
let keys={};try{keys=JSON.parse(raw.slice(i,raw.lastIndexOf("}")+1))}catch(e){console.log("keys not parseable from output:",e.message)}
for(const m of r.messages||[]){const e=m.privateEnvelope||m.message?.privateEnvelope;try{console.log(JSON.stringify(p.decryptMailJson?p.decryptMailJson(e,keys[e.keyId]):Object.keys(e)))}catch(x){console.log("ERR",x.message)}}
})()'
echo "######## TASK 3: rotate"
mc mailbox rotate-keys juniper --token-file ~/tok
mc mailbox rotate-keys juniper --rotate-mailbox --token-file ~/tok
mc mailbox rotate-keys juniper --rotate-mailbox --reason "lost the key" --yes --token-file ~/tok
mc mailbox rotate-keys birch --rotate-mailbox --token-file ~/tok
mc health
echo "######## wrangler log"; tail -60 ~/wr.log
echo "######## live, public doors only"
for u in https://mail.ouro.bot/health https://mail.ouro.bot/v1/mail/juniper/messages https://events.ouro.bot/v1/hooks/juniper-made-up/github https://vault.ouro.bot/alive; do echo "$u"; curl -s -w '\n[%{http_code}]\n' $u; done
curl -s -w '\n[%{http_code}]\n' -X POST https://events.ouro.bot/v1/hooks/juniper-made-up/github -d '{}'
