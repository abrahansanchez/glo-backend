import {openingAgent} from '../../services/voice/retell/OpeningVoice.js';
import {isProviderDatabase,signupDatabase} from '../../services/hostedSignupScope.js';
import {protectedLines} from '../../services/phone/protectedLines.js';
import {forwardingPurchase} from './c6ForwardingPurchase.mjs';
import twilio from 'twilio';
import {randomUUID,randomInt} from 'node:crypto';
import {isPersonalCaller} from '../../services/phone/PersonalCallRules.js';
import {coveredForwarding} from '../../services/phone/JourneyForwarding.js';
import {createRetellRegistrationTransport} from '../../services/voice/retell/RegistrationTransport.js';

export async function mountForwardingInventory(app,{express,Barber,Assignment,config,keys,pin,retell,origin,client=twilio(keys.accountSid,keys.token),http=fetch}){
 const {destination:retained,providerSid:retainedSid,caller}=config;
 const pairingWords='maple velvet copper lemon robin ocean marble cedar tulip silver river amber willow purple coral meadow'.split(' ');
 const base='/api/voice/line-check',incoming=origin+base+'/incoming';
 if(!isProviderDatabase(Barber.db.name)||config.incoming!==incoming||pin.state!=='VERIFIED'||pin.origin!==origin||
    retained===caller||retained===protectedLines().borrowedLine||(caller===protectedLines().borrowedLine&&!config.verificationCallerAuthorized))throw Error('FORWARDING_SCOPE_INVALID');
 const db=Barber.db.db,choices=db.collection('journeynumberchoices'),probes=db.collection('journeylineprobes'),rings=db.collection('c6dedicatedrings');
 const registered=createRetellRegistrationTransport({enabled:true,allowGreetingOverride:true,apiKey:retell.apiKey,http,
  hostedTools:Barber.db.name===signupDatabase?config.hostedTools:undefined});
 if(Barber.db.name===signupDatabase&&!config.hostedTools)throw Error('HOSTED_RETELL_TOOLS_REQUIRED');
 const purchase=config.freshPurchaseEnabled?forwardingPurchase({db,client,accountSid:keys.accountSid,incoming,retained,caller}):null;
 async function lineFor(id,session){
  const row=await choices.findOne({_id:id,'selected.strategy':'forward_existing'},{session});
  return bindingForChoice(row,session);
 }
 async function bindingForChoice(row,session){
  if(row?.selected?.strategy!=='forward_existing'||row.forwardingInventoryKey!==row.selected.number)return null;
  if(row.forwardingInventoryKey===retained)return config.demoDedicated?null:{destination:retained,providerSid:retainedSid};
  const op=await purchase?.record(row._id,session);
  return op?.state==='ROUTED'&&op.number===row.selected.number&&op.optionId===row.selected.optionId?
   {destination:op.number,providerSid:op.providerSid}:null;
 }
 async function owned({destination,providerSid}){
  const line=await client.incomingPhoneNumbers(providerSid).fetch();
  if(line.phoneNumber!==destination||line.accountSid!==keys.accountSid||line.voiceUrl!==incoming||line.voiceMethod!=='POST'||!line.capabilities.voice)throw Error('FORWARDING_ROUTE_MISMATCH');
  return {phoneNumber:destination,sid:providerSid};
 }
 if(!config.demoDedicated)await owned({destination:retained,providerSid:retainedSid});
 async function verificationCallerAvailable(){
  const lines=await client.incomingPhoneNumbers.list({phoneNumber:caller,limit:1});
  return lines.some(line=>line.phoneNumber===caller&&line.accountSid===keys.accountSid&&line.capabilities?.voice===true);
 }
 const inventory={purchase,async assignmentOperational(owner, assignment){
  if(!assignment || assignment.status!=="assigned" || String(assignment.barberId)!==String(owner._id))return false;
  const binding=await lineFor(String(owner._id));
  if(!binding || binding.destination!==assignment.phoneNumber || binding.providerSid!==assignment.providerSid)return false;
  return Boolean(await owned(binding));
 },async lookup(number){return client.lookups.v2.phoneNumbers(number).fetch({fields:'line_type_intelligence'});},
 async option(id,input){
  const row=id&&await choices.findOne({_id:id});
  if(config.demoDedicated&&row?.forwardingInventoryKey===retained)throw Error('FORWARDING_CONFIGURATION_CHANGED');
  if(purchase&&row?.forwardingInventoryKey!==retained)return purchase.option(id,input);
  await owned({destination:retained,providerSid:retainedSid});return {optionId:retainedSid,number:retained};
 },options(id){
  async function bound(){const line=await lineFor(id);if(!line)throw Error('FORWARDING_OWNER_MISMATCH');return owned(line);}
  return {baseUrl:origin,provider:{searchAvailableNumbers:async()=>[await bound()],findOwnedNumber:bound,purchaseNumber:async()=>{throw Error('PURCHASE_DISABLED');}},
   async reconcileLoan(line,assignment){const expected=await lineFor(id);if(!expected||line?.sid!==expected.providerSid||String(assignment.barberId)!==id||assignment.numberKey!==expected.destination)throw Error('FORWARDING_OWNER_MISMATCH');return line;}};
 }};
 async function currentOwner(id,session){
  return ownerForChoice(await choices.findOne({_id:id,'selected.strategy':'forward_existing'},{session}),session);
 }
 async function ownerForChoice(row,session){
  const binding=await bindingForChoice(row,session);if(!binding)return null;
  const {destination,providerSid}=binding;
  const assignment=()=>Assignment.exists({barberId:row._id,status:'assigned',role:'inbound_routing',phoneNumber:destination,providerSid}).session(session||null);
  const billing=()=>db.collection('billingcommercialaccounts').findOne({businessId:row._id,status:{$in:['TRIALING','ACTIVE']}},{session,projection:{journeyLine:1}});
  const barber=()=>Barber.exists({_id:row._id,accountDeletedAt:null,productType:'individual'}).session(session||null);
  const [assigned,account,activeOwner]=session
   ? [await assignment(),await billing(),await barber()]
   : await Promise.all([assignment(),billing(),barber()]);
  if(!assigned||!activeOwner||account?.journeyLine?.providerSid!==providerSid||account.journeyLine.phoneNumber!==destination||account.journeyLine.publicNumber!==row.selected.publicNumber)return null;
  return {...row,destination,providerSid};
 }
 const transport={verificationCallerAvailable,guidedProviderSid:retainedSid,async guidedProviderSids(){const sids=await db.collection('c6forwardingpurchases').distinct('providerSid',{state:'ROUTED'});return config.demoDedicated?sids:[retainedSid,...sids];},evidenceMode:'CARRIER_OBSERVED',async checkCarrier(line){
  const supported=(line.destination===retained||purchase&&/^\+1\d{10}$/.test(line.destination))&&line.publicNumber!==caller&&coveredForwarding({...line,number:line.destination});
  return {...line,activationSupported:supported,restorationSupported:supported,expiresAt:new Date(Date.now()+30*86400000)};
 },async authorized({ownerId,line,publicNumber}){
  const row=await currentOwner(ownerId);return row?._id===ownerId&&row.selected.publicNumber===publicNumber&&line.providerSid===row.providerSid&&Boolean(await owned(row));
 },async dial(row){
  const current=await currentOwner(row.ownerId);
  if(current?._id!==row.ownerId||row.providerSid!==current.providerSid||current.selected.publicNumber!==row.publicNumber)throw Error('LINE_CHANGED');
  const xml=new twilio.twiml.VoiceResponse();
  xml.gather({input:'dtmf speech',numDigits:10,finishOnKey:'',language:'en-US',hints:pairingWords.join(','),timeout:15,speechTimeout:1,action:origin+base+'/heard?operation='+row._id,method:'POST'});
  xml.pause({length:80});xml.hangup();
  return (await client.calls.create({to:row.publicNumber,from:caller,timeout:58,timeLimit:120,twiml:xml.toString()})).sid;
 },async dialRestoration(probe){
  const binding=await lineFor(probe.ownerId);if(!binding)throw Error('LINE_CHANGED');
  const {providerSid,destination}=binding;const row=await choices.findOne({_id:probe.ownerId,forwardingInventoryKey:destination});
  if(probe.providerSid!==providerSid||probe.bridgeNumber!==destination||row?.selected.publicNumber!==probe.publicNumber)throw Error('LINE_CHANGED');
  await owned(binding);
  return (await client.calls.create({to:probe.publicNumber,from:caller,timeout:45,timeLimit:45,
   twiml:'<Response><Say>This is your Glo line check. After hanging up, confirm in Glo where you answered this call.</Say><Hangup/></Response>'})).sid;
 },async restorationEvidence(probe){
  const destination=probe.bridgeNumber;
  const call=await client.calls(probe.outboundSid).fetch();
  if(call.sid!==probe.outboundSid||call.from!==caller||call.to!==probe.publicNumber||call.direction!=='outbound-api'||
    call.status!=='completed'||!(Number(call.duration)>0)||!call.startTime||!call.endTime||Date.now()-new Date(call.endTime)<3000)return null;
  const begin=new Date(+new Date(call.startTime)-2000),end=new Date(+new Date(call.endTime)+2000);
  const ingress=await probes.findOne({_id:probe._id,ownerId:probe.ownerId,providerSid:probe.providerSid,bridgeNumber:destination,publicNumber:probe.publicNumber});
  if(ingress?.restorationInboundSid){
   const leg=await client.calls(ingress.restorationInboundSid).fetch();
   if(leg.sid!==ingress.restorationInboundSid||leg.direction!=='inbound'||leg.to!==destination||!leg.startTime)return null;
   if(+new Date(leg.startTime)>=+begin&&+new Date(leg.startTime)<=+end){
    return leg.from===caller&&leg.forwardedFrom===probe.publicNumber?'FORWARDED':null;
   }
  }
  const incoming=await client.calls.list({to:destination,startTimeAfter:begin,startTimeBefore:end,limit:100});
  if(incoming.length>=100)return null;
  const overlaps=incoming.filter(x=>x.direction==='inbound'&&x.to===destination);
  if(overlaps.some(x=>x.from===caller&&x.forwardedFrom===probe.publicNumber))return 'FORWARDED';
  return overlaps.length?null:'ANSWERED_NO_INBOUND';
 },async observed(probe){
  const ring=await rings.findOne({_id:probe.callId,ownerId:probe.ownerId,operation:probe._id,retellId:{$type:'string'}});
  if(!ring)return false;
  if(ring.sipAnswered===true&&ring.greetingHeard===true)return true;
  const result=await http('https://api.retellai.com/v2/get-call/'+encodeURIComponent(ring.retellId),{redirect:'error',signal:AbortSignal.timeout(4500),headers:{Authorization:'Bearer '+retell.apiKey}});
  if(!result.ok)return false;
  const call=await result.json();
  return call.call_id===ring.retellId&&call.agent_id===pin.agentId&&call.metadata?.glo_registration_attempt===ring.attempt&&
   ['ongoing','ended'].includes(call.call_status)&&call.transcript_object?.some(t=>t.role==='agent'&&t.content?.trim());
 }};
 const parser=express.urlencoded({extended:false,limit:'12kb'});
 const voice=(suffix,handler)=>app.post(base+suffix,parser,async(q,r)=>{
  try{
   const outbound=suffix==='/heard'||suffix==='/greeting';
   if(q.body.AccountSid!==keys.accountSid||(outbound&&q.body.From!==caller)||!/^CA[a-f0-9]{32}$/i.test(q.body.CallSid)||
    !twilio.validateRequest(keys.token,q.get('x-twilio-signature')||'',origin+q.originalUrl,q.body))return r.sendStatus(403);
   const probe=outbound?await probes.findOne({_id:q.query.operation,outboundSid:q.body.CallSid,publicNumber:q.body.To}):null;
   const destination=outbound?probe?.bridgeNumber:q.body.To;
   if(!destination)return r.sendStatus(403);
   if(suffix==='/incoming'&&q.body.From===caller){
    // Capture the signed ingress before customer routing, including on an ended account.
    // The read path checks this SID against Twilio and the outbound call's time window.
    await probes.updateOne({guided:true,direction:'restoration',state:'PENDING',guidedActive:true,bridgeNumber:destination,
     expiresAt:{$gt:new Date()},restorationInboundSid:{$exists:false}},{$set:{restorationInboundSid:q.body.CallSid}});
   }
   const choice=await choices.findOne({forwardingInventoryKey:destination});
   const row=await ownerForChoice(choice);

   const xml=new twilio.twiml.VoiceResponse();
   if(!row){
    const archived=choice?.closedForwardingSelection;
    const providerSid=archived?.number===destination?(await purchase?.record(choice._id))?.providerSid:(await bindingForChoice(choice))?.providerSid;
    const held=await db.collection('journeynumberreleases').findOne({businessId:choice?._id,providerSid,phoneNumber:destination,
     strategy:'forward_existing',status:{$in:['SCHEDULED','RELEASE_PENDING']}});
    if(!held)return r.sendStatus(409);
    xml.say('This receptionist is no longer taking calls.');xml.hangup();
    return r.type('text/xml').send(xml.toString());
   }
   await handler(q,row,xml);return r.type('text/xml').send(xml.toString());
  }catch{return r.sendStatus(503);}
 });
 async function ring(q,row,xml,operation=null){
  const excluded=await isPersonalCaller(db,row._id,q.body.From);
  const forwardedLine=!operation&&q.body.Direction==='inbound'&&q.body.From!==caller&&
   q.body.ForwardedFrom===row.selected.publicNumber&&q.body.To===row.destination
   ?{publicNumber:row.selected.publicNumber,destination:row.destination,providerSid:row.providerSid}:null;
  await rings.updateOne({_id:q.body.CallSid,ownerId:row._id,operation},{$setOnInsert:{attempt:randomUUID(),excluded,forwardedLine}},{upsert:true});
  xml.dial({timeout:12,answerOnBridge:true,action:origin+base+'/result',method:'POST'}).client(row._id);
 }
 voice('/incoming',async(q,row,xml)=>{
  const {destination,providerSid}=row;
  if(q.body.From===caller){
   const replay=await probes.findOne({ownerId:row._id,providerSid,bridgeNumber:destination,direction:'activation',guided:true,$or:[{candidateSid:q.body.CallSid},{callId:q.body.CallSid}]});
   if(replay&&(replay.state!=='PENDING'||!replay.guidedActive||replay.expiresAt<=new Date()||replay.publicNumber!==row.selected.publicNumber)){xml.hangup();return;}
   if(replay?.callId===q.body.CallSid){
    await rings.updateOne({_id:q.body.CallSid,ownerId:row._id,operation:replay._id},{$setOnInsert:{attempt:randomUUID()}},{upsert:true});
    await receptionist({_id:q.body.CallSid,ownerId:row._id},row,xml);return;
   }
   if(replay?.phrase||replay?.pairingDigits){playPairing(xml,replay);return;}
  }
  const probe=q.body.From===caller&&/^CA[a-f0-9]{32}$/i.test(q.body.ParentCallSid||'')&&
   await probes.findOneAndUpdate({ownerId:row._id,providerSid,direction:'activation',publicNumber:row.selected.publicNumber,
    bridgeNumber:destination,state:'PENDING',guidedActive:true,expiresAt:{$gt:new Date()},outboundSid:q.body.ParentCallSid,
    $or:[{callId:null},{callId:q.body.CallSid}]},{$set:{callId:q.body.CallSid}},{returnDocument:'after'});
  if(!probe){
   if(q.body.From===caller){
    const active={ownerId:row._id,providerSid,direction:'activation',guidedActive:true,state:'PENDING',publicNumber:row.selected.publicNumber,
     bridgeNumber:destination,expiresAt:{$gt:new Date()},callId:null};
    await probes.updateOne(active,{$set:{uncorrelatedInbound:true}});
    if(!q.body.ParentCallSid&&(!q.body.ForwardedFrom||q.body.ForwardedFrom===row.selected.publicNumber)){
     // Only a signed inbound leg reporting this exact public line may play digits.
     // The outbound call to the business SIM only listens.
     const challenge=q.body.ForwardedFrom===row.selected.publicNumber
      ? {pairingDigits:String(randomInt(1000000000,10000000000))}
      : {phrase:Array.from({length:8},()=>pairingWords[randomInt(pairingWords.length)]).join(' ')};
     const candidate=await probes.findOneAndUpdate({...active,candidateSid:null},{$set:{candidateSid:q.body.CallSid,...challenge}},{returnDocument:'after'});
     if(candidate){playPairing(xml,candidate);return;}
     const duplicate=await probes.findOne({ownerId:row._id,providerSid,bridgeNumber:destination,candidateSid:q.body.CallSid});
     if(duplicate){xml.hangup();return;}
    }
   }
   await ring(q,row,xml);return;
  }
  await rings.updateOne({_id:q.body.CallSid,ownerId:row._id,operation:probe._id},{$setOnInsert:{attempt:randomUUID()}},{upsert:true});
  await receptionist({_id:q.body.CallSid,ownerId:row._id},row,xml);
 });
 function playPairing(xml,probe){
  xml.pause({length:1});
  if(probe.pairingDigits)xml.play({digits:probe.pairingDigits});else xml.say(probe.phrase);
  xml.redirect({method:'POST'},origin+base+'/paired?operation='+probe._id);
 }
 voice('/heard',async(q,row,xml)=>{
  const {destination,providerSid}=row;
  const phrase=String(q.body.SpeechResult||'').toLowerCase().replace(/[^a-z ]/g,' ').trim().split(/\s+/).join(' ');
  const filter={_id:q.query.operation,ownerId:row._id,providerSid,publicNumber:row.selected.publicNumber,bridgeNumber:destination,outboundSid:q.body.CallSid,
   direction:'activation',guided:true,state:'PENDING',guidedActive:true,expiresAt:{$gt:new Date()}};
  if(q.body.To!==row.selected.publicNumber){xml.hangup();return;}
  const digits=q.body.Digits;
  const proof=/^[0-9]{10}$/.test(digits||'')?{pairingDigits:digits}:phrase?{phrase}:null;
  const paired=proof&&await probes.updateOne({...filter,candidateSid:{$type:'string'},callId:null,...proof},
   [{$set:{callId:'$candidateSid'}},{$unset:['phrase','pairingDigits']}]);
  if(!paired?.matchedCount){
   await failPairing({...filter,candidateSid:{$type:'string'},callId:null});
   if(!await probes.findOne({...filter,callId:{$type:'string'}})){xml.hangup();return;}
  }
  // Listen on the already-paired outbound leg. The SIM hears no prompts.
  const greetingCallback=origin+base+'/greeting?operation='+q.query.operation;
  const language=(await Barber.findById(row._id).select('preferredLanguage').lean())?.preferredLanguage;
  xml.gather({input:'speech',language:language==='es'?'es-US':'en-US',timeout:8,speechTimeout:'auto',
   partialResultCallback:greetingCallback,partialResultCallbackMethod:'POST',action:greetingCallback,method:'POST'});
  // Backstop for the listen-only probe if the SIP side never answers.
  xml.pause({length:20});xml.hangup();
 });
 function greetingWords(value){
  return String(value||'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[];
 }
 voice('/greeting',async(q,row,xml)=>{
  const probe=await probes.findOne({_id:q.query.operation,ownerId:row._id,outboundSid:q.body.CallSid,callId:{$type:'string'},
   publicNumber:q.body.To,bridgeNumber:row.destination,providerSid:row.providerSid,direction:'activation',guided:true,state:'PENDING'});
  if(probe){
   const filter={_id:probe.callId,ownerId:row._id,operation:probe._id,retellId:{$type:'string'}};
   const record=await rings.findOne(filter);
   const prefix=record?.greetingPrefix;
   const words=greetingWords(q.body.UnstableSpeechResult||q.body.SpeechResult);
   if(prefix?.length>=3&&prefix.every((word,index)=>words[index]===word)){
    const heard=await rings.findOneAndUpdate(filter,{$set:{greetingHeard:true}},{returnDocument:'after'});
    if(heard?.sipAnswered)void transport.reconcilePending?.();
   }
  }
  // A final recognition result may arrive before the SIP status callback.
  xml.pause({length:8});xml.hangup();
 });
 app.post(base+'/sip-answer',parser,async(q,r)=>{
  try{
   if(q.body.AccountSid!==keys.accountSid||!twilio.validateRequest(keys.token,q.get('x-twilio-signature')||'',origin+q.originalUrl,q.body))return r.sendStatus(403);
   if(q.body.CallStatus!=='in-progress'||!/^CA[0-9a-f]{32}$/i.test(q.body.ParentCallSid||'')||
    !/^CA[0-9a-f]{32}$/i.test(q.body.CallSid||'')||typeof q.query.operation!=='string')return r.sendStatus(400);
   const record=await rings.findOne({_id:q.body.ParentCallSid,operation:q.query.operation,retellId:{$type:'string'}});
   if(!record||q.body.To!=='sip:'+record.retellId+'@sip.retellai.com')return r.sendStatus(403);
   const answered=await rings.findOneAndUpdate({_id:record._id,ownerId:record.ownerId,operation:record.operation,retellId:record.retellId},{$set:{sipAnswered:true}},{returnDocument:'after'});
   if(answered?.greetingHeard)void transport.reconcilePending?.();
   return r.sendStatus(204);
  }catch{return r.sendStatus(503);}
 });
 function failPairing(filter){
  return probes.updateOne(filter,{$set:{state:'FAILED',guidedActive:false,reasonCode:'FORWARDED_CALL_CORRELATION_INCONCLUSIVE'},$unset:{phrase:1,pairingDigits:1,challenge:1}});
 }
 voice('/paired',async(q,row,xml)=>{
  const {destination,providerSid}=row;
  const filter={_id:q.query.operation,ownerId:row._id,providerSid,bridgeNumber:destination,publicNumber:row.selected.publicNumber,
   direction:'activation',state:'PENDING',expiresAt:{$gt:new Date()},candidateSid:q.body.CallSid};
  if(q.body.From!==caller){xml.hangup();return;}
  // The two signed callbacks can arrive in either order. Proceed immediately
  // when paired, and give a delayed listener the previous six-second grace.
  const until=Date.now()+6000;
  let candidate=await probes.findOne(filter);
  while(candidate && !candidate.callId && Date.now()<until){
   await new Promise(resolve=>setTimeout(resolve,200));
   candidate=await probes.findOne(filter);
  }
  if(candidate&&!candidate.callId){
   await failPairing({...filter,guided:true,guidedActive:true,callId:null});
   candidate=await probes.findOne(filter);
  }
  if(candidate?.callId!==q.body.CallSid){xml.hangup();return;}
  await rings.updateOne({_id:q.body.CallSid,ownerId:row._id,operation:q.query.operation},{$setOnInsert:{attempt:randomUUID()}},{upsert:true});
  await receptionist({_id:q.body.CallSid,ownerId:row._id},row,xml);
 });
 voice('/result',async(q,row,xml)=>{
  if(!['busy','failed','no-answer','canceled'].includes(q.body.DialCallStatus)){xml.hangup();return;}
  const filter={_id:q.body.CallSid,ownerId:row._id};
  const ring=await rings.findOne(filter,{projection:{excluded:1}});
  if(!ring||ring.excluded||await isPersonalCaller(db,row._id,q.body.From)){xml.hangup();return;}
  if(!['busy','no-answer'].includes(q.body.DialCallStatus)||q.body.DialBridged==='true'){xml.hangup();return;}
  const updated=await rings.updateOne({...filter,operation:null,excluded:false},{$set:{customerFallback:true}});
  if(!updated.matchedCount){xml.hangup();return;}
  xml.redirect({method:'POST'},origin+base+'/customer-fallback');
 });
 async function receptionist(filter,row,xml){
  const first=await rings.findOneAndUpdate({...filter,excluded:{$ne:true},dispatching:{$ne:true}},{$set:{dispatching:true}},{returnDocument:'after'});
  if(first){
   const owner=await Barber.findById(row._id).select('preferredLanguage receptionist.greeting').lean();
   const response=await registered.registerPhoneCall({agent_id:pin.agentId,agent_version:pin.agentVersion,direction:'inbound',metadata:{glo_registration_attempt:first.attempt},
    agent_override:{agent:openingAgent(owner.preferredLanguage),retell_llm:{begin_message:owner.receptionist.greeting}}});
   await rings.updateOne(filter,{$set:{retellId:response.call_id,greetingPrefix:greetingWords(owner.receptionist.greeting).slice(0,3)}});
  }
  const saved=await rings.findOne(filter);if(!saved?.retellId)throw Error('RETELL_REGISTRATION_PENDING');
  // This bridge is exclusive to a matched verification attempt. Ending it promptly
  // lets Retell publish the greeting transcript even when live reads have no turns.
  xml.dial({timeout:8,timeLimit:8}).sip({statusCallback:origin+base+'/sip-answer?operation='+saved.operation,statusCallbackEvent:'answered',statusCallbackMethod:'POST'},'sip:'+saved.retellId+'@sip.retellai.com');
 }
 return {inventory,transport,async mountBooking(commercial){
  const {mountDedicatedBooking}=await import('./c6DedicatedBooking.mjs');
  return mountDedicatedBooking(app,{Barber,Assignment,commercial,keys,retell,origin,pin,customerPin:config.customerPin,provider:registered,currentOwner,client});
 },credential:keys.pushCredentialSid,async credentialsFor(user){
  if((await currentOwner(String(user._id)))?._id!==String(user._id))return null;
  if(keys.apsEnvironment!=='development'||!keys.pushCredentialSid)throw Object.assign(Error('Development Voice credential unavailable'),{voiceCode:'VOICE_DEVELOPMENT_CREDENTIAL_UNAVAILABLE'});
  return {TWILIO_ACCOUNT_SID:keys.accountSid,TWILIO_API_KEY_SID:keys.apiKeySid,TWILIO_API_KEY_SECRET:keys.apiKeySecret,TWILIO_PUSH_CREDENTIAL_SID:keys.pushCredentialSid};
 }};
}
