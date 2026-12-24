import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {createHash, generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import Stripe from 'stripe';
import twilio from 'twilio';
import {startHarness} from '../services/retellActionsHarness.js';

const h=await startHarness();
const isolated=process.argv.includes('--isolated');
const database=isolated?'glo_render_signup_test':'glo_device_journey_c6';
const invite=randomUUID();
const origin=isolated?'https://glo-backend-yaho.onrender.com/c6':'https://example.invalid/c6', bundle='com.anonymous.glomobile', googleId='fixture.apps.googleusercontent.com';
const secret=()=>randomBytes(32).toString('hex');
const sid=(prefix,n)=>prefix+n.repeat(32);
const keys={accountSid:sid('AC','1'),token:secret(),apiKeySid:sid('SK','2'),apiKeySecret:secret(),pushCredentialSid:sid('CR','3'),apsEnvironment:'development'};
const caller='+12025550110', publicNumber='+12025550160', deviceId='fresh-owner-installation';
const profile={origin,publishableKey:'pk_test_fixture',stripeAccountId:'acct_fixture',taxReviewed:true,
  identity:{native:{confirmed:true,bundleId:bundle,teamId:'TEAMTEST01'},appleKey:generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'pem',type:'pkcs8'}),
    apple:{clientId:bundle,audiences:[bundle],nonceTransform:'DIRECT',keyId:'FIXTURE001'},vaultKey:randomBytes(32).toString('base64'),
    google:{cloudClientVerified:true,cloudBundleId:bundle,cloudClientType:'IOS',cloudProjectId:'fixture',expectedCloudProjectId:'fixture',audiences:[googleId],
      iosClientId:googleId,authorizedParties:[googleId],flow:'IOS_AUTHSESSION_PKCE',pkceMethod:'S256',redirectConfirmed:true,nonceTransform:'DIRECT'}},
  voice:{keys,retell:{apiKey:secret(),signingKey:secret()},agent:{origin,state:'VERIFIED',agentId:'fixture_agent',agentVersion:1},
    inventory:{caller,destination:'+12025550111',demoDedicated:true,freshPurchaseEnabled:true,verificationCallerAuthorized:true,incoming:origin+'/api/voice/line-check/incoming'},
    production:{bundleId:bundle,apsEnvironment:'production',releaseProfile:'c6-voice-production-v1',accountSid:keys.accountSid,credentialSid:sid('CR','5'),certExpiresAt:new Date(Date.now()+86400000).toISOString()}},
  calendar:{allowedCalendarIds:['fixture'],principalEmail:'fixture@example.invalid',clientId:googleId,clientSecret:secret()}};
const port=h.connection.getClient().options.hosts[0].port;
if(isolated){
 const routes={read_business_context:'context',check_bundle_availability:'availability',prepare_booking:'prepare-booking',commit_booking:'commit-booking'};
 profile.voice.inventory.hostedTools={'fixture_agent@1':[{name:'end_call',type:'end_call'},...Object.entries(routes).map(([name,path])=>({name,type:'custom',url:origin+'/api/voice/retell/tools/'+path}))]};
}
const fixturePassword=secret();
if(isolated)await h.connection.getClient().db('admin').command({createUser:'fixture_signup',pwd:fixturePassword,roles:[{role:'readWrite',db:database}]});
const signSecret='whsec_'+secret();
const child=fork('c6/main.mjs',[],{execArgv:['--experimental-loader','./tests/preview/fresh-hooks.mjs'],env:{
  PATH:process.env.PATH,SystemRoot:process.env.SystemRoot, NODE_ENV:'test',CALENDAR_REOPEN_TIMING:process.argv.includes('--calendar')?'1':'0',C6_JWT_SECRET:secret(),C6_CURSOR_KEY:secret(),
  C6_SIGNUP_INVITE_SHA256:createHash('sha256').update(invite).digest('hex'),
  C6_MONGO_URI:'mongodb://'+(isolated?'fixture_signup:'+fixturePassword+'@':'')+'127.0.0.1:'+port+'/'+database+'?directConnection=true&authSource=admin',C6_STRIPE_SECRET_KEY:'sk_test_fixture',C6_STRIPE_WEBHOOK_SECRET:signSecret,
  C6_STRIPE_PRICES:JSON.stringify({individual:{standard:'price_indstandard',intro:'price_indintro'},shop:{standard:'price_shopstandard',intro:'price_shopintro'}}),
  C6_WORKER_OWNER:'render',C6_LEGACY_ROUTE_OWNER:'parent',C6_PROVIDER_PROFILE:JSON.stringify(profile),
  C6_PROTECTED_LINES_JSON:JSON.stringify({borrowedLine:caller,authorizedCaller:'+12025550112',purchaseExcludedSuffixes:['0110','0111','0112','0113']})}});
const exit=once(child,'exit');
let token,sub;
let voiceReads=0;
child.on('message',m=>{if(m.fixtureVoiceRead)voiceReads++;});
child.on('message',m=>{if(m.fixtureSubscription)sub=m.fixtureSubscription});
try{
  const [ready]=await Promise.race([once(child,'message'),exit.then(()=>{throw Error('C6 failed to boot')})]);
  const base='http://127.0.0.1:'+ready.port;
  async function req(path,method='GET',body,headers={}){
    const res=await fetch(base+path,{method,headers:{'content-type':'application/json','x-glo-signup-invite':invite,...(token?{authorization:'Bearer '+token}:{}),'Idempotency-Key':randomUUID(),...headers},body:body&&JSON.stringify(body)});
    const json=await res.json();
    assert.ok(res.ok,method+' '+path+' '+res.status+' '+(json.code??json.reasonCode??JSON.stringify(json)));
    return json.data??json;
  }
  const status=()=>req('/api/onboarding/status?contract=mobile-v1&deviceId='+deviceId);
  const auth={email:'fixture@example.invalid',password:secret()};
  if(isolated)assert.equal((await fetch(base+'/api/auth/register',{method:'POST'})).status,403);
  await req('/api/auth/register','POST',{...auth,name:'Fresh Owner',phone:'+12025550122'});
  token=(await req('/api/auth/login','POST',auth)).token;
  assert.equal((await status()).nextAction.type,'COMPLETE_BUSINESS_SETUP');
  const week=Object.fromEntries('mon tue wed thu fri sat sun'.split(' ').map(d=>[d,{isClosed:false,open:'09:00',close:'18:00'}]));
  for(const [part,body] of Object.entries({profile:{personalName:'Fresh Owner',businessName:'Fixture Shop'},services:{services:[{name:'Haircut',durationMinutes:30,price:25}]},
    schedule:{timezone:'America/New_York',businessHours:week,bufferMinutes:0,defaultServiceDurationMinutes:30},receptionist:{preferredLanguage:'en',greeting:'Welcome to the fixture.',greetingMode:'custom'}}))
    await req('/api/phone/setup/premium-individual/'+part,'PUT',body);
  const initialNumberStep=await status();
  assert.equal(initialNumberStep.nextAction.type,'SELECT_NUMBER');
  if(isolated){
    assert.equal(initialNumberStep.keepNumberAction.type,'KEEP_EXISTING_NUMBER');
    for(let read=0;read<2;read++)assert.deepEqual(await req(initialNumberStep.nextAction.path),{options:[]});
    assert.equal(await h.connection.getClient().db(database).collection('journeynumberchoices').countDocuments(),0);
  }
  const keep='/api/number/options/keep';
  await req(keep+'/lookup','POST',{publicNumber,confirmed:true});
  let selection={};
  if(isolated){
    await assert.rejects(req(keep,'POST',{publicNumber,carrier:'T_MOBILE_US',simRef:'fixture-sim',providerConfirmed:true}),/CONFIRM_DESTINATION_PURCHASE/);
    const offered=await req(keep+'/destinations','POST',{publicNumber});
    selection={confirmedDestination:offered.numbers[0],confirmPurchase:true};
    await assert.rejects(req(keep,'POST',{...selection,confirmedDestination:'+12025550189',publicNumber,carrier:'T_MOBILE_US',simRef:'fixture-sim',providerConfirmed:true}),/FORWARDING_INVENTORY_UNAVAILABLE/);
  }
  await req(keep,'POST',{...selection,publicNumber,carrier:'T_MOBILE_US',simRef:'fixture-sim',providerConfirmed:true});
  if(isolated){
    const retry=await req(keep,'POST',{...selection,publicNumber,carrier:'T_MOBILE_US',simRef:'fixture-sim',providerConfirmed:true});
    assert.equal(retry.number,selection.confirmedDestination);
    assert.equal((await req(initialNumberStep.nextAction.path)).selected.number,selection.confirmedDestination);
    assert.equal(await h.connection.getClient().db(database).collection('c6forwardingpurchases').countDocuments(),0);
  }
  const action=(await status()).nextAction;
  assert.equal(action.type,'REVIEW_OFFER');await req(action.path);
  await req('/api/billing/offer/accept','POST',{offerVersion:'glo-usd-individual-20261210-v3',accepted:true});
  const setup=await req('/api/billing/payment-method/setup','POST',{});
  const card=once(child,'message');child.send({fixtureCard:setup.setupIntentId});assert.ok((await card)[0].fixtureCardConfirmed);
  await req('/api/billing/payment-method/confirm','POST',{setupIntentId:setup.setupIntentId});
  let claim;
  for(let i=0;i<4;i++){claim=await req('/api/number/resume','POST',{});if(claim.state!=='CLAIM_PENDING')break;}
  assert.equal(claim.state,'ACTIVATION_PENDING',JSON.stringify(claim));
  const event={id:'evt_fixture',created:Math.floor(Date.now()/1000),type:'customer.subscription.created',api_version:'2023-10-16',livemode:false,data:{object:sub}};
  const sig=new Stripe('sk_test_fixture').webhooks.generateTestHeaderString({payload:JSON.stringify(event),secret:signSecret});
  await req('/api/stripe/test-webhook','POST',event,{'stripe-signature':sig});
  if(isolated){
    const foreign={...event,data:{object:{...sub,customer:'cus_other_fixture',metadata:{}}}};
    const signature=new Stripe('sk_test_fixture').webhooks.generateTestHeaderString({payload:JSON.stringify(foreign),secret:signSecret});
    assert.deepEqual(await req('/api/stripe/test-webhook','POST',foreign,{'stripe-signature':signature}),{received:true,ignored:true});
    await assert.rejects(req('/api/stripe/test-webhook','POST',foreign,{'stripe-signature':sig}),/STRIPE_SIGNATURE_REJECTED/);
  }
  assert.equal((await status()).nextAction.type,'CONNECT_CALENDAR');
  const life=await req('/api/billing/subscription/lifecycle');
  assert.equal(life.status,'TRIALING');
  assert.ok(Math.abs(Date.parse(life.trialEndsAt)-Date.parse(life.trialStartedAt)-7*86400000)<=1000);
  await req('/api/number/resume','POST',{});
  const db=h.connection.getClient().db(database);
  assert.equal(await db.collection('phonenumberassignments').countDocuments({phoneNumber:'+12025550187',status:'assigned'}),1);
  assert.equal(await db.collection('c6forwardingpurchases').countDocuments({state:'ROUTED'}),1);
  if(isolated && process.argv.includes('--calendar')){
    const business='/api/booking/v1/businesses/'+life.businessId;
    const readsBefore=voiceReads,start=performance.now();
    const ctx=await req(business+'/context');
    assert.equal(ctx.capabilities.googleEnabled,true,'Reload context disabled Google');
    assert.equal(ctx.externalCalendarCapabilities.enabled,true);
    const root='/api/calendar/businesses/'+life.businessId;
    assert.deepEqual(await req(root+'/connections'),[]);
    console.log('Calendar context and connections (serial fixture):',Math.round(performance.now()-start),'ms, Voice reads:',voiceReads-readsBefore);
    assert.equal(voiceReads,readsBefore,'Calendar screen should not wait for a Voice provider');
    const oauth=await req(root+'/oauth','POST',{mode:'export',returnUrl:origin+'/calendar/return'});
    const state=new URL(oauth.authorizationUrl).searchParams.get('state');
    const done=await fetch(base+'/api/calendar/google/callback?code=fixture&state='+state,{redirect:'manual'});
    assert.equal(done.status,303);
    const conn=(await req(root+'/connections'))[0];
    const path=root+'/connections/'+conn.id;
    const calendars=await req(path+'/calendars');
    assert.equal(calendars[0].id,'fixture');
    await req(path+'/sources','PUT',{sources:[{calendarId:'fixture',visibility:'busy',required:true,exportEnabled:true,staffCalendarId:null}]});
    const day=new Date(Date.now()+86400000).toISOString().slice(0,10);
    const dateAfter=new Date(Date.now()+172800000).toISOString().slice(0,10);
    const range=await req(business+'/calendars/range?from='+day+'&to='+dateAfter);
    assert.ok(range.items.some(x=>x.source==='EXTERNAL_BUSY'&&x.busy&&x.startAt===day+'T15:00:00.000Z'));
    console.log('PASS hosted Reload, OAuth callback, selected calendar and known busy interval (simulated Google)');
  }else await req('/api/calendar/skip','POST',{});
  await req('/api/phone/personal-calls?deviceId='+deviceId,'PUT',{revision:0,decision:'SKIPPED',numbers:[]});
  if(!isolated)await assert.rejects(req('/api/voice/production/46/token?deviceId='+deviceId),/VOICE_BUILD_NOT_APPROVED/);
  for(const build of isolated?[47,48,49]:[47,48,49,50,51]){
    await assert.rejects(req('/api/voice/production/'+build+'/token?deviceId='+deviceId),/VOICE_BUILD_NOT_APPROVED/);
  }
  let previousIdentity;
  for(const build of isolated?[43,45,46,50,51]:[43,45]){
    const voice='/api/voice/production/'+build;
    const grant=await req(voice+'/token?deviceId='+deviceId);
    const claims=JSON.parse(Buffer.from(grant.token.split('.')[1],'base64url').toString());
    assert.equal(claims.grants.voice.push_credential_sid,profile.voice.production.credentialSid);
    assert.equal(claims.grants.identity,grant.identity);
    if(previousIdentity)assert.equal(grant.identity,previousIdentity);
    previousIdentity=grant.identity;
    assert.equal(claims.grants.voice.incoming.allow,true);
    assert.equal((await req(voice+'/registration','POST',{deviceId,challenge:grant.registrationChallenge,outcome:'REGISTERED'})).state,'SDK_REGISTERED');
    assert.equal((await req(voice+'/registration?deviceId='+deviceId)).state,'SDK_REGISTERED');
  }
  const probe='/api/phone/verification/activation';
  const started=await req(probe,'POST',{});
  assert.equal(started.state,'PENDING');
  const path='/api/voice/line-check/incoming';
  const params={AccountSid:keys.accountSid,From:caller,To:'+12025550187',CallSid:sid('CA','2'),ParentCallSid:sid('CA','1'),ForwardedFrom:publicNumber};
  async function callback(route,fields){
    const response=await fetch(base+route,{method:'POST',headers:{'x-twilio-signature':twilio.getExpectedTwilioSignature(keys.token,origin+route,fields)},body:new URLSearchParams(fields)});
    assert.equal(response.status,200);
    return response.text();
  }
  if(process.argv.includes('--carrier-pairing')){
    delete params.ParentCallSid;
    const challenge=await callback(path,params);
    const digits=challenge.match(/digits="(\d{10})"/)?.[1];
    assert.ok(digits);
    assert.equal((await req(probe)).state,'PENDING');
    const query='?operation='+started.operationId;
    const listener=await callback('/api/voice/line-check/heard'+query,{AccountSid:keys.accountSid,CallSid:sid('CA','1'),To:publicNumber,From:caller,Digits:digits});
    assert.match(listener,/Gather/);
    assert.match(await callback('/api/voice/line-check/paired'+query,params),/sip:fixture_call/);
  }else{
    assert.match(await callback(path,params),/sip:fixture_call/);
  }
  assert.equal((await req(probe)).state,'VERIFIED');
  token=(await req('/api/auth/login','POST',auth)).token;
  const last=await status();assert.equal(last.nextAction.type,'READY');
  assert.equal((await req(last.nextAction.path)).context.accountId,life.businessId);
  if(process.argv.includes('--up-next')){
    // The harness owns this disposable database. Count actual DB reads on an authenticated reopen.
    const starts=new Date(Date.now()+3600000),ends=new Date(+starts+1800000);
    const owner=(await db.collection('barbers').findOne({email:auth.email}))._id;
    const call={barberId:owner,callSid:sid('CA','9'),finalized:true,outcome:'CALL_ENDED',createdAt:new Date(),finalizedAt:new Date()};
    const record=await db.collection('voicecallrecords').insertOne(call);
    const calls=await req('/api/dashboard/transcripts');
    const recent=await req('/api/dashboard/transcripts?page=1&limit=3');
    assert.deepEqual(recent.transcripts,calls.transcripts.slice(0,3));
    assert.ok(recent.transcripts.some(row=>row._id===String(record.insertedId)));
    console.log('PASS same-owner recent call preview matches Calls including the saved voice record');
    const saved=await db.collection('appointments').insertOne({barberId:owner,startAt:starts,endAt:ends,status:'confirmed',service:'Fixture haircut'});
    const root='/api/booking/v1/businesses/'+life.businessId;
    const day='?calendarId=OWNER&from='+new Date().toISOString()+'&to='+new Date(+ends+3600000).toISOString();
    await db.command({profile:2});
    for(const [label,path] of [['workspaces','/api/booking/v1/workspaces'],['context',root+'/context'],['range',root+'/calendars/range'+day],['dashboard',last.nextAction.path]]){
      const start=new Date(),data=await req(path);
      if(label==='range'||label==='dashboard')assert.ok((data.schedule??data).items.some(item=>item.id===String(saved.insertedId)));
      const reads=await db.collection('system.profile').countDocuments({ts:{$gte:start},op:{$in:['query','command']},$or:[{'command.find':{$exists:true}},{'command.aggregate':{$exists:true}}],ns:{$ne:database+'.system.profile'}});
      console.log(label,'read operations:',reads);
    }
    await db.command({profile:0});
  }
  if(process.argv.includes('--restored-guidance')){
    const activation=await db.collection('journeylineprobes').findOne({_id:started.operationId});
    const verifiedAt=new Date();
    await db.collection('journeylineprobes').insertOne({...activation,_id:'synthetic-restoration',direction:'restoration',ownerConfirmed:true,state:'VERIFIED',verifiedAt,createdAt:verifiedAt});
    const restoration='/api/phone/verification/restoration';
    const result=await req(restoration);
    assert.equal(result.verifiedAt,verifiedAt.toISOString());
    const guidance=await req(restoration+'/guidance');
    assert.equal(guidance.action.command,'##21#');
    assert.equal(guidance.action.enabled,true);
    assert.equal(guidance.nextAction.method,'POST');
    console.log('PASS prior verified restoration retains turn-off command and fresh line check');
    const ordinary={AccountSid:keys.accountSid,Direction:'inbound',To:params.To,From:'+12025550154',CallSid:sid('CA','a')};
    for(const [n,source,allowed] of [['a','+12025550155',false],['b',publicNumber,true]]){
      const fields={...ordinary,CallSid:sid('CA',n),ForwardedFrom:source};
      assert.match(await callback(path,fields),/<Client>/);
      assert.match(await callback('/api/voice/line-check/result',{...fields,DialCallStatus:process.argv.includes('--ring-out')?'no-answer':'busy'}),/customer-fallback/);
      const bridge=await callback('/api/voice/line-check/customer-fallback',fields);
      if(allowed)assert.match(bridge,/<Sip\b/);else assert.doesNotMatch(bridge,/<Sip\b/);
    }
    console.log('PASS ordinary fallback after restoration requires exact signed forwarded source');
  }
  console.log('PASS fresh signup through signed simulated trial, number claim, device registration, forwarded call, AI answer and Dashboard');
}finally{if(child.connected)child.send({type:'C6_DRAIN'});await exit;await h.close();}
