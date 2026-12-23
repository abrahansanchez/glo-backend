import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {fork,spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import mongoose from 'mongoose';
import Stripe from 'stripe';
import {paidTrialFixture} from './paidTrialFixture.mjs';
import {bindFixtureModels,fixture} from '../services/retellActionsHarness.js';
import {RetellBookingService} from '../../c6/services/voice/retell/BookingService.js';
import {createRetellRegistrationRepository} from '../../c6/services/voice/retell/RegistrationRepository.js';

assert.equal(process.platform,'win32');
const uri=process.env.GLO_STAGING_URI, url=new URL(uri), stage='glo_render_c6_stage';
assert.equal(url.pathname,'/'+stage);
const con=await mongoose.createConnection(uri,{autoCreate:false,autoIndex:false,serverSelectionTimeoutMS:15000}).asPromise();
const db=con.db;
const roles=(await db.command({connectionStatus:1})).authInfo.authenticatedUserRoles;
assert.deepEqual(roles,[{role:'readWrite',db:stage}]);
const prefix=randomBytes(12).toString('hex'), email='rollback-'+prefix+'@example.invalid';
const key=randomBytes(32).toString('hex'), preview=randomBytes(32).toString('hex');
const env={C6_MONGO_URI:uri,C6_JWT_SECRET:key,C6_CURSOR_KEY:key,C6_PREVIEW_KEY:preview,
  C6_STRIPE_SECRET_KEY:'sk_test_fixture',C6_STRIPE_WEBHOOK_SECRET:'whsec_'+key,C6_BILLING_WORKER:'enabled',
  C6_STRIPE_PRICES:'{"individual":{"intro":"price_intro","standard":"price_standard"}}'};
let linux,linuxExit,windows,base,token;
async function request(path,method='GET',body,headers={}){
 const r=await fetch(base+path,{method,headers:{'content-type':'application/json','x-glo-preview-key':preview,
   ...(token?{authorization:'Bearer '+token}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
 return [r.status,await r.json()];
}
const status=()=>request('/api/onboarding/status?contract=mobile-v1');
try {
 // Only synthetic rows from this rehearsal are allowed in an already-used staging workspace.
 if(await db.collection('barbers').findOne({email:{ $not:/^rollback-[a-f0-9]{24}@example\.invalid$/ }},{projection:{_id:1}}))throw Error('STAGE_HAS_OTHER_OWNERS');
 const linuxPath=process.env.GLO_REHEARSAL_LINUX_DIR;
 assert.match(linuxPath,/^\/tmp\/[A-Za-z0-9._-]+$/);
 linux=spawn('wsl.exe',['--cd',linuxPath,process.env.GLO_REHEARSAL_LINUX_NODE||'node','tests/preview/atlas-host.mjs'],{stdio:['pipe','pipe','inherit']});
 linuxExit=once(linux,'exit');const output=createInterface({input:linux.stdout})[Symbol.asyncIterator]();
 linux.stdin.write(JSON.stringify(env)+'\n');
 const line=(await output.next()).value;assert.match(line??'',/^READY \d+$/);
 base='http://127.0.0.1:'+line.slice(6)+'/c6';
 const credentials={email,password:randomBytes(24).toString('hex')};
 assert.equal((await request('/api/auth/register','POST',{...credentials,name:'Rollback Fixture',phone:'+12025550123'}))[0],201);
 token=(await request('/api/auth/login','POST',credentials))[1].token;assert.ok(token);
 const owner=await db.collection('barbers').findOne({email}),id=String(owner._id);
 assert.equal((await status())[0],200);
 const billing=db.collection('billingcommercialaccounts'),ids={_id:prefix,businessId:id,
   stripeCustomerId:'cus_'+prefix,stripeSubscriptionId:'sub_'+prefix};
 await billing.insertOne({...ids,status:'ACTIVE',launchState:'STANDARD',paidCycles:0,includedRemaining:0,terms:{includedSeconds:15000}});
 const t=Math.floor(Date.now()/1000), invoice={id:'evt_'+prefix,type:'invoice.paid',api_version:'2023-10-16',created:t,livemode:false,
   data:{object:{id:'in_'+prefix,customer:ids.stripeCustomerId,subscription:ids.stripeSubscriptionId,status:'paid',livemode:false,
     amount_paid:9900,currency:'usd',billing_reason:'subscription_cycle',lines:{data:[{type:'subscription',period:{start:t,end:t+2592000}}]}}}};
 const pay=()=>request('/api/stripe/test-webhook','POST',invoice,{'stripe-signature':new Stripe('sk_test_fixture').webhooks.generateTestHeaderString({payload:JSON.stringify(invoice),secret:env.C6_STRIPE_WEBHOOK_SECRET})});
 assert.equal((await pay())[0],200);
 const [bad,reason]=await status();assert.equal(bad,503);assert.equal(reason.reasonCode,'PRODUCT_CHANGE_REVIEW_REQUIRED');assert.equal(reason.retryable,true);
 console.log('PASS malformed paid row reproduced 503 PRODUCT_CHANGE_REVIEW_REQUIRED');
 const complete=paidTrialFixture(ids);
 await billing.updateOne({_id:prefix},{$set:{product:complete.product,terms:complete.terms,termsHash:complete.termsHash,acceptedAt:complete.acceptedAt}});
 const [ok,initial]=await status();assert.equal(ok,200);assert.equal(initial.data.businessId,id);assert.equal(initial.data.nextAction.type,'CONNECT_CALENDAR');
 console.log('PASS same session reads CONNECT_CALENDAR after fixture correction');
 const settings=await request('/api/phone/setup/premium-individual/profile','PUT',{personalName:'Rollback Owner',businessName:'Rollback Fixture'});
 assert.equal(settings[0],200);
 const greet=await request('/api/phone/setup/premium-individual/receptionist','PUT',{preferredLanguage:'es',greetingMode:'custom',greeting:'Bienvenidos al ensayo.'});
 assert.equal(greet[0],200);
 const pushed=await request('/api/push/register','POST',{expoPushToken:'ExpoPushToken['+prefix+']'});
 assert.equal(pushed[0],200);
 const skip=await request('/api/calendar/skip','POST',{});
 assert.equal(skip[0],200);assert.equal(skip[1].data.nextAction.type,'PERSONAL_CALLS');
 // Model the historical completion receipt of a returning barber. No carrier verification is simulated here.
 const hours=Object.fromEntries(['sun','mon','tue','wed','thu','fri','sat'].map(d=>[d,{isClosed:false,open:'00:00',close:'23:59'}]));
 await db.collection('barbers').updateOne({_id:owner._id},{$set:{barberName:'Rollback Fixture',productType:'individual',
   services:[{name:'Haircut',price:25,durationMinutes:30}],availability:{timezone:'UTC',businessHours:hours,bufferMinutes:0,blackoutDates:[]},
   journeyDashboardReceipt:{version:'independent-dashboard-v1',ownerId:id,completedAt:new Date()}}});
 const harness=await bindFixtureModels(con);
 const clock=Date.now(),slot=new Date(Math.ceil((clock+3600000)/1800000)*1800000);
 if(slot.getUTCHours()===23&&slot.getUTCMinutes()===30)slot.setUTCHours(24,0);
 const call=await fixture(harness,{BookingService:RetellBookingService,businessId:id,fixtureTime:clock,sequence:parseInt(prefix.slice(0,11),16)});
 const binding=await call.authorize(),proposal=await call.service.prepare(binding,{...call.args,date:slot.toISOString().slice(0,10),time:slot.toISOString().slice(11,16)});
 assert.ok(proposal.proposalId,proposal.reasonCode);const confirm={proposalId:proposal.proposalId,confirmation:'AFFIRMATIVE'};
 const booked=await call.service.commit(binding,confirm);assert.equal(booked.status,'BOOKED');
 // Seed the synthetic returning owner's subscription projection used by the booking reads.
 await db.collection('barbers').updateOne({_id:owner._id},{$set:{stripeSubscriptionId:ids.stripeSubscriptionId,stripeCustomerId:ids.stripeCustomerId}});
 await db.collection('subscriptions').updateOne({barber:owner._id,stripeSubscriptionId:ids.stripeSubscriptionId},{$set:{stripeCustomerId:ids.stripeCustomerId,status:'active',commercialOfferVersion:complete.terms.version,commercialPaidPeriodVerified:true,currentPeriodEndsAt:new Date((t+2592000)*1000)}},{upsert:true});
 async function dashboard(){
   const [ok,s]=await status();assert.equal(ok,200);assert.equal(s.data.businessId,id);assert.equal(s.data.nextAction.type,'READY');
   const [http,b]=await request(s.data.nextAction.path);assert.equal(http,200,b.code);assert.equal(b.data.context.accountId,id);
   assert.equal(b.data.schedule.items.filter(i=>i.id===String(booked.appointmentId)).length,1);
   const saved=await db.collection('barbers').findOne({_id:owner._id});
   assert.equal(saved.preferredLanguage,'es');
   assert.equal(saved.receptionist.greeting,'Bienvenidos al ensayo.');
   assert.equal(saved.expoPushToken,'ExpoPushToken['+prefix+']');
   assert.equal((await db.collection('journeycalendardecisions').findOne({_id:id})).decision,'SKIPPED');
   const [historyStatus]=await request('/api/dashboard/transcripts');assert.equal(historyStatus,200);
   const path='/api/booking/v1/businesses/'+id;
   const qs=new URLSearchParams({from:new Date(+slot-3600000).toISOString(),to:new Date(+slot+3600000).toISOString()});
   const [r,range]=await request(path+'/calendars/range?'+qs);
   assert.equal(r,200,'calendar '+r+' '+range.reasonCode);
   assert.equal(range.data.items.filter(item=>item.source==='APPOINTMENT'&&item.id===String(booked.appointmentId)).length,1);
   const [d,detail]=await request(path+'/appointments/'+booked.appointmentId);
   assert.equal(d,200,'detail '+d+' '+detail.reasonCode);assert.equal(detail.data.id,String(booked.appointmentId));
   console.log('PASS same bearer: READY, Dashboard, calendar range, detail all 200; same booking');

 }
 await dashboard();
 linux.stdin.end('drain\n');assert.equal((await output.next()).value,'DRAINED');assert.equal((await linuxExit)[0],0);linux=null;
 windows=fork(process.env.GLO_REHEARSAL_WINDOWS_ENTRY || new URL('../../c6/main.mjs',import.meta.url),[],{env:{...env,C6_LEGACY_ROUTE_OWNER:'parent',C6_WORKER_OWNER:'windows-recovery',SystemRoot:process.env.SystemRoot,PATH:process.env.PATH}});
 const [msg]=await Promise.race([once(windows,'message'),once(windows,'exit').then(()=>{throw Error('WINDOWS_FAILED')})]);
 base='http://127.0.0.1:'+msg.port;
 await dashboard();
 const fresh=await mongoose.createConnection(uri).asPromise();
 try{
   const {models}=await bindFixtureModels(fresh);
   const repository=createRetellRegistrationRepository({Model:models.Registration,now:()=>new Date(clock)});
   const svc=new RetellBookingService({repository,ProposalModel:models.Proposal,BarberModel:models.Barber,AppointmentModel:models.Appointment});
   const replay=await svc.commit(await repository.findByProviderCallId(call.callId),confirm);
   assert.equal(replay.replayed,true);assert.equal(String(replay.appointmentId),String(booked.appointmentId));
   assert.equal(await models.Appointment.countDocuments({barberId:id}),1);
 }finally{await fresh.close();}
 assert.equal((await pay())[0],200);const balance=await billing.findOne({_id:prefix});
 assert.equal(balance.paidCycles,1);assert.equal(balance.includedRemaining,15000);
 console.log('PASS Atlas Linux drained, Windows same session READY, same owner Dashboard and appointment; one booking and one invoice allowance after replay');
}finally{
 if(linux){linux.stdin.end('drain\n');await linuxExit;}
 if(windows?.connected){const done=once(windows,'exit');windows.send({type:'C6_DRAIN'});await done;}
 await con.close();
}
