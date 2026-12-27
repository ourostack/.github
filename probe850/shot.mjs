import {chromium} from 'playwright';
const b=await chromium.launch();const p=await b.newPage({viewport:{width:1280,height:800}});
await p.goto('https://vault.ouro.bot/');await p.waitForTimeout(8000);await p.screenshot({path:'vault.png'});
console.log(await p.innerText('body'));
const l=p.getByText(/create account/i).first();if(await l.count()){await l.click();await p.waitForTimeout(4000);await p.screenshot({path:'vault-create.png'});console.log(await p.innerText('body'))}
await b.close();
