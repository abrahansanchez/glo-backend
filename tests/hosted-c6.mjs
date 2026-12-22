import { startHarness, fixture } from './services/retellActionsHarness.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import Stripe from 'stripe';
import {RetellBookingService} from '../c6/services/voice/retell/BookingService.js';
const h=await startHarness();
const db=h.connection.getClient().db('glo_render_c6_stage');
const mongoPort=h.connection.getClient().options.hosts[0].port;
const uri=name=>'mongodb://127.0.0.1:'+mongoPort+'/'+name+'?directConnection=true';
const secret='whsec_'+randomBytes(32).toString('hex'), jwt=randomBytes(48).toString('hex');
const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');
const port=socket.address().port;await new Promise(r=>socket.close(r));
const previewKey=randomBytes(32).toString('hex');
const origin='http://127.0.0.1:'+port, headers={'content-type':'application/json','x-glo-preview-key':previewKey};
let server,exited;
async function boot(){
 server=spawn(process.execPath,['server.js'],{stdio:['ignore','inherit','inherit'],env:{
 PATH:process.env.PATH,HOME:process.env.HOME,NODE_ENV:'test',PORT:String(port),
 MONGO_URI:uri('glo_render_legacy_stage'),JWT_SECRET:randomBytes(32).toString('hex'),
 STRIPE_SECRET_KEY:'sk_test_fixture',TWILIO_HTTP_AUTH_MODE:'enforce',TWILIO_ACCOUNT_SID:'AC'+'1'.repeat(32),
 TWILIO_AUTH_TOKEN:'synthetic',OPENAI_API_KEY:'sk-fixture',APP_BASE_URL:'https://render-stage.invalid',
 C6_PREVIEW_DRIVER_ENABLED:'true',RENDER_GIT_COMMIT:process.env.GLO_TEST_COMMIT,
 C6_ENABLED:'true',C6_PREVIEW_KEY:previewKey,C6_JWT_SECRET:jwt,C6_CURSOR_KEY:jwt,C6_MONGO_URI:uri('glo_render_c6_stage'),
 C6_STRIPE_SECRET_KEY:'sk_test_fixture',C6_STRIPE_PRICES:'{"individual":{"intro":"price_intro","standard":"price_standard"}}',
 C6_STRIPE_WEBHOOK_SECRET:secret,C6_BILLING_WORKER:'enabled'}});
 exited=once(server,'exit');
 for(let i=0;i<150;i++){if(server.exitCode!==null)throw Error('server exited');
 if((await fetch(origin+'/c6/api',{headers}).catch(()=>null))?.ok)return;await wait(150);}
 throw Error('C6 boot timeout');
}
async function stop(){if(server && server.exitCode===null){server.kill();await exited;}}
try{
 await boot();
 assert.equal((await fetch(origin+'/c6/api')).status,404);
 for(const path of ['/api/voice/incoming','/voice/incoming'])
   assert.equal((await fetch(origin+path,{method:'POST'})).status,403);
 const sms=await fetch(origin+'/api/sms/inbound',{method:'POST',body:new URLSearchParams({From:'+12025550123',To:'+12025550124',Body:'CANCEL'})});
 assert.equal(sms.status,200);assert.match(await sms.text(),/couldn.t find an upcoming appointment/i);
 assert.equal((await fetch(origin+'/c6/test/load',{method:'POST',headers})).status,404);
 console.log('PASS legacy voice/SMS and disabled load route');
 const auth={email:'rehearsal@example.invalid',password:randomBytes(24).toString('hex')};
 const post=(path,body)=>fetch(origin+path,{method:'POST',headers,body:JSON.stringify(body)});
 assert.equal((await post('/c6/api/auth/register',{...auth,name:'Render fixture',phone:'+12025550123'})).status,201);
 const login=await (await post('/c6/api/auth/login',auth)).json();assert.ok(login.token);
 const owner=await db.collection('barbers').findOne({email:auth.email});
 const sessionHeaders={...headers,authorization:'Bearer '+login.token};
 assert.equal((await fetch(origin+'/c6/api/onboarding/status?contract=mobile-v1',{headers:sessionHeaders})).status,200);
 const profile=await fetch(origin+'/c6/api/phone/setup/premium-individual/profile',{method:'PUT',headers:sessionHeaders,
    body:JSON.stringify({personalName:'Synthetic Owner',businessName:'Synthetic Shop'})});
 assert.equal(profile.status,200);
 assert.equal((await db.collection('barbers').findOne({_id:owner._id})).barberName,'Synthetic Shop');
 const t=Math.floor(Date.now()/1000),id=String(owner._id);
 await db.collection('billingcommercialaccounts').insertOne({_id:'stage-paid',businessId:id,stripeSubscriptionId:'sub_fixture',
   stripeCustomerId:'cus_fixture',status:'ACTIVE',launchState:'STANDARD',paidCycles:0,terms:{includedSeconds:15000},includedRemaining:0});
 const event={id:'evt_stage123',api_version:'2023-10-16',created:t,type:'invoice.paid',livemode:false,data:{object:{
   id:'in_stage123',subscription:'sub_fixture',customer:'cus_fixture',status:'paid',currency:'usd',amount_paid:9900,
   billing_reason:'subscription_cycle',livemode:false,lines:{data:[{type:'subscription',period:{start:t,end:t+2592000}}]}}}};
 const payload=JSON.stringify(event),signature=new Stripe('sk_test_fixture').webhooks.generateTestHeaderString({payload,secret});
 const send=sig=>fetch(origin+'/c6/api/stripe/test-webhook',{method:'POST',headers:{...headers,'stripe-signature':sig},body:payload});
 assert.equal((await send('bad')).status,400);
 const concurrent=await Promise.all(Array.from({length:6},()=>send(signature)));assert.ok(concurrent.every(r=>r.status===200));
 for(const n of [1,2,4]){
   const calls=[];for(let k=0;k<n;k++)calls.push(await fixture(h,{BookingService:RetellBookingService}));
   const run=async f=>{
     const binding=await f.authorize(),p=await f.service.prepare(binding,f.args);
     const payload={proposalId:p.proposalId,confirmation:'AFFIRMATIVE'};
     assert.equal((await f.service.commit(binding,payload)).status,'BOOKED');
     assert.equal((await f.service.commit(binding,payload)).status,'BOOKED');
     assert.equal(await f.models.Appointment.countDocuments({barberId:f.businessId}),1);
   };
   await Promise.all([...calls.map(run),...calls.map(async()=>assert.equal((await send(signature)).status,200))]);
   console.log(n+' synthetic booking call(s) plus signed invoice retries passed.');
 }

 assert.equal((await accountsRead()).paidCycles,1);
 async function accountsRead(){return db.collection('billingcommercialaccounts').findOne({_id:'stage-paid'});}
 async function workerReady(){
   for(let i=0;i<42;i++){const result=await fetch(origin+'/c6/health/ready',{headers});
      const status=await result.json();if(result.ok && status.billingWorker==='enabled')return; if(i===0||i===41) console.log('HEARTBEAT',result.status,status);await wait(2000);}
   throw Error('billing worker heartbeat timeout');
 }
 const driver=spawn(process.execPath,['tests/preview/drive.mjs'],{stdio:'inherit',env:{
   PREVIEW_ORIGIN:origin+'/c6',PREVIEW_KEY:previewKey,PREVIEW_INVOICE_SECRET:secret,PREVIEW_COMMIT:process.env.GLO_TEST_COMMIT}});
 assert.equal((await once(driver,'exit'))[0],0);
 await workerReady();await stop();await boot();await workerReady();
 assert.equal((await send(signature)).status,200);assert.equal((await accountsRead()).paidCycles,1);
 assert.equal((await accountsRead()).includedRemaining,15000);
 console.log('PASS billing worker restart, signed replay and one allowance');
}finally{await stop();await h.close();}
