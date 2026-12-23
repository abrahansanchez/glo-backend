import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {createServer} from 'node:net';
import {setTimeout as wait} from 'node:timers/promises';
const input=createInterface({input:process.stdin})[Symbol.asyncIterator]();
const env=JSON.parse((await input.next()).value);
if(new URL(env.C6_MONGO_URI).pathname!=='/glo_render_c6_stage'||!env.C6_STRIPE_SECRET_KEY.startsWith('sk_test_')||env.C6_PROVIDER_PROFILE)throw Error('STAGE_REQUIRED');
const socket=createServer().listen(0,'127.0.0.1');await once(socket,'listening');
const port=socket.address().port;await new Promise(r=>socket.close(r));
process.env.GLO_TEST_MONGOD='/usr/bin/mongod';
const {startHarness}=await import('../services/retellActionsHarness.js');
const legacy=await startHarness();
const legacyPort=legacy.connection.getClient().options.hosts[0].port;
const child=spawn(process.execPath,['server.js'],{env:{...env,PORT:String(port),PATH:process.env.PATH,
 C6_ENABLED:'true',MONGO_URI:'mongodb://127.0.0.1:'+legacyPort+'/legacy_fixture',
 JWT_SECRET:'synthetic-legacy',STRIPE_SECRET_KEY:'sk_test_fixture',TWILIO_HTTP_AUTH_MODE:'enforce',
 TWILIO_ACCOUNT_SID:'AC'+'1'.repeat(32),TWILIO_AUTH_TOKEN:'fixture',OPENAI_API_KEY:'sk-fixture',
 APP_BASE_URL:'https://render-stage.invalid'},stdio:['ignore','pipe','pipe']});
const exit=once(child,'exit');
let drained=false;
child.stdout.setEncoding('utf8');
let tail='';
child.stdout.on('data',s=>{tail=(tail+s).slice(-500);if(tail.includes('C6_DRAIN_COMPLETE'))drained=true;});
child.stderr.on('data',b=>{if(String(b).includes('C6_START_FAILED'))console.error(String(b).match(/C6_START_FAILED [A-Za-z_0-9]+/)?.[0]||'C6_START_FAILED');});
try {
  for(let i=0;i<300;i++){
    const response=await fetch('http://127.0.0.1:'+port+'/c6/api',{headers:{'x-glo-preview-key':env.C6_PREVIEW_KEY}}).catch(()=>null);
    if(response?.ok)break;
    if(i===299||child.exitCode!==null)throw Error('LINUX_BOOT_FAILED');
    await wait(400);
  }
  console.log('READY '+port);
  if((await input.next()).value!=='drain')throw Error('ABORT');
}finally{
 try {
  const kids=fs.readFileSync('/proc/'+child.pid+'/task/'+child.pid+'/children','utf8').trim().split(/ +/).filter(Boolean);
  if(kids.length!==1){child.kill('SIGTERM');await exit;throw Error('WORKER_INVENTORY_UNCONFIRMED');}
  child.kill('SIGTERM');
  const [code]=await exit;
  if(code!==0||!drained||kids.some(pid=>fs.existsSync('/proc/'+pid)))throw Error('TAKEOVER_BLOCKED');
  const live=fs.readdirSync('/proc').filter(pid=>/^\d+$/.test(pid)&&Number(pid)!==process.pid).filter(pid=>{
    try{return fs.readlinkSync('/proc/'+pid+'/cwd')===process.cwd()&&/server[.]js|c6\/main[.]mjs/.test(fs.readFileSync('/proc/'+pid+'/cmdline','utf8'));}catch{return false;}
  });
  if(live.length)throw Error('REPLACEMENT_PRESENT');
  const post=await fetch('http://127.0.0.1:'+port+'/c6/api/stripe/test-webhook',{method:'POST',signal:AbortSignal.timeout(2000)}).catch(e=>e.cause?.code);
  if(post!=='ECONNREFUSED')throw Error('WRITE_GATE_UNCONFIRMED');
  console.error('PASS C6_DRAIN_COMPLETE; exit 0; source worker PID gone, no same-directory replacement, source POST refused');
 } finally { await legacy.close(); }
}
console.log('DRAINED');
