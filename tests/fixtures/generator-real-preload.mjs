import {TcgdexClient} from '/var/home/user/Documents/dev/pokemon-tcg-card-bot/dist/src/api/tcgdex.js';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {setTimeout} from 'node:timers/promises';
const {cards,sets}=JSON.parse(readFileSync(new URL('./generator-real-fixtures.json',import.meta.url),'utf8'));
let entered=false;
async function gate(){
 if(!process.env.QA_BARRIER||entered)return;
 entered=true;
 writeFileSync(process.env.QA_BARRIER+'/'+process.env.QA_ROLE+'.ready','ready');
 const start=Date.now();
 while(!['set','text'].every(role=>existsSync(process.env.QA_BARRIER+'/'+role+'.ready'))){
  if(Date.now()-start>10000)throw new Error('Generator overlap barrier timed out');
  await setTimeout(5);
 }
}
TcgdexClient.prototype.listSets=async()=>sets.map(({id,name})=>({id,name}));
TcgdexClient.prototype.listCards=async()=>cards.map(({id,name})=>({id,name}));
TcgdexClient.prototype.getSet=async id=>{await gate();const result=sets.find(s=>s.id===id);if(!result)throw new Error('Unexpected set id '+id);return structuredClone(result);};
TcgdexClient.prototype.getCard=async id=>{await gate();const result=cards.find(c=>c.id===id);if(!result)throw new Error('Unexpected card id '+id);return structuredClone(result);};
