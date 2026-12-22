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
const child=spawn(process.execPath,['render-c6.mjs'],{env:{...env,PORT:String(port),PATH:process.env.PATH},stdio:['ignore','pipe','pipe']});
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
  child.kill('SIGTERM');
  const [code]=await exit;
  if(code!==0||!drained)throw Error('TAKEOVER_BLOCKED');
}
console.log('DRAINED');
