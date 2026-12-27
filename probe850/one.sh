set -x
git clone -q https://github.com/ourostack/ouro-work-substrate ~/ows && cd ~/ows && git checkout -q "$1" && git log -1 --format='%H %cI'
echo "=== package"; mkdir -p ~/pkg && (cd ~/pkg && npm init -y >/dev/null && npm install @ouro.bot/work-protocol 2>&1 | tail -8)
echo "=== CLI before install"; node --version; node tools/mail-control-ax/mail-control.mts --help 2>&1 | head -60
echo "=== README first commands"; time npm install 2>&1 | tail -15
C="node tools/mail-control-ax/mail-control.mts"
$C --help; echo "rc=$?"
$C; echo "rc=$?"
$C health; echo "rc=$?"
$C mailbox ensure --help; echo "rc=$?"
$C ensure-mailbox --agent juniper; echo "rc=$?"
cat package.json | sed -n '1,60p'
node tools/mail-control-ax/serve-local.mts --help & sleep 6; kill %1
node -e 'const a=require("./actions/generated/actions.json");console.log(JSON.stringify(a,null,1).slice(0,9000))'
