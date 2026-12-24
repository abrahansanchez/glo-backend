import {openingAgent} from './OpeningVoice.js';
import {isProviderDatabase} from '../../hostedSignupScope.js';
import {protectedLines} from '../../phone/protectedLines.js';
import {personalCallResponse} from '../../phone/PersonalCallRules.js';
import twilio from 'twilio';
import express from 'express';
import {createBusinessCanary} from '../../booking/BusinessCanary.js';
import {verifyDeclaredIndexes} from '../../booking/verifyIndexes.js';
import {validateTwilioTransportRequest} from '../../security/twilioTransportAuth.js';
import {unavailableWords} from '../../phone/AnsweringControl.js';
import {createRetellRegistrationRepository} from './RegistrationRepository.js';
import {createRetellCallRegistration} from './CallRegistration.js';
import {createRetellSandboxHandoff} from './SandboxHandoff.js';
import {mountRetellReadOnlyTools} from './mountReadOnlyTools.js';
import {ingestCommercialRetell} from '../../billing/CommercialRetell.js';
import {pilotCallBudgets,pilotVoiceIndexes} from './PilotCallBudgets.js';
import {mobileResultPath,walkthroughMobileRing,walkthroughFallbackPolicy,walkthroughBookingPermitted} from './WalkthroughMobileRing.js';
export {walkthroughFallbackPolicy} from './WalkthroughMobileRing.js';

export const pilotVoicePaths=Object.freeze({incoming:'/api/voice/incoming',screen:'/api/voice/pilot/screen',
 status:'/api/voice/pilot/status',complete:'/api/voice/pilot/complete'});
const namespace='independent-ordinary-voice';
const signed=(req,path,auth)=>req.originalUrl===path&&validateTwilioTransportRequest({...auth,
 requestPath:path,params:req.body,signature:req.get('x-twilio-signature')}).valid;
const reply=(res,status=200,language)=>{const x=new twilio.twiml.VoiceResponse();
 if(language)x.say({language:language==='es'?'es-MX':'en-US'},unavailableWords(language));
 x.hangup();return res.status(status).type('text/xml').send(x.toString());};

export async function mountPilotVoice(app,{config,connection,models,commercial,provider,signingKey,twilioToken,
 accountSid,did,heading,readRoute,walkthroughCaller,readWalkthroughStep,readWalkthroughIngressStep=readWalkthroughStep,readWalkthroughHandoffOnly=async()=>false,walkthroughFinalStep=3,pathPrefix='',loan,dedicated,now=()=>new Date()}){
 const {businessId,origin}=config,db=connection.db;
 const c6=Boolean(loan && config.target==='glo_device_journey_c6' && connection.name===config.target && pathPrefix==='/c6' &&
  did===protectedLines().borrowedLine && walkthroughCaller===protectedLines().authorizedCaller && businessId===loan.ownerId);
 const forwarded=Boolean(dedicated && !loan && !walkthroughCaller && pathPrefix==='/c6' && isProviderDatabase(connection.name) && config.target===connection.name &&
  did===dedicated.destination && did!==protectedLines().borrowedLine && /^\+1\d{10}$/.test(did));
 if(dedicated&&!forwarded)throw Error('DEDICATED_FORWARDING_SCOPE_INVALID');
 if(!forwarded&&!c6 && (!['','/walkthrough'].includes(pathPrefix)||(walkthroughCaller||pathPrefix)&&!/^glo_customer_walkthrough_[a-z0-9]+$/.test(config.target)))throw Error('WALKTHROUGH_DATABASE_REQUIRED');
 const publicPaths=Object.fromEntries(Object.entries(pilotVoicePaths).map(([k,v])=>[k,pathPrefix+(forwarded&&k==='incoming'?'/api/voice/line-check/customer-fallback':c6&&k==='incoming'?'/api/voice/loan/incoming':v)]));
 if(walkthroughCaller&&typeof readWalkthroughStep!=='function')throw Error('WALKTHROUGH_CALL_WINDOW_REQUIRED');
 const maxCallSeconds=forwarded||c6||walkthroughCaller&&[5,6,7].includes(walkthroughFinalStep)?300:120;
 const mobileRing=walkthroughCaller?walkthroughMobileRing({db,businessId,accountSid,did,origin,pathPrefix,caller:walkthroughCaller,c6,remainingSeconds:loan?.remainingSeconds,allowCorrectedCall:walkthroughFinalStep===4,allowLongBooking:walkthroughFinalStep===5,allowMobileRetry:walkthroughFinalStep===6,allowCompletionRetry:walkthroughFinalStep===7,now}):null;
 const {Barber,Assignment,Registration,Appointment,Proposal,Fence,Calendar,VoiceRecord,Receipt}=models;
 if(connection.name!==config.target||Object.values(models).some(m=>m.db!==connection)||
   commercial.service.repository.appDb!==db||commercial.usage.maxCallSeconds!==maxCallSeconds)throw Error('PILOT_VOICE_BINDING_REQUIRED');
 await pilotVoiceIndexes(db);
 await verifyDeclaredIndexes({Registration,Proposal,VoiceRecord,Receipt},{ttlAllowed:['VoiceCallRecord','RetellTranscriptReceipt']});
 const canary=createBusinessCanary({connection,now});
 const budgets=pilotCallBudgets({db,businessId,now,maxCallSeconds,abandonedBeforeAnswer:dedicated?.abandonedBeforeAnswer});
 const commercialDb=commercial.service.repository.db,calls=commercialDb.collection('billingcallreservations');
 const auth={authToken:twilioToken,appBaseUrl:origin};
 const scope=async(id,{session,fence=false,expectedRevision}={})=>{
  if(id!==businessId)throw Error('PILOT_CALL_SCOPE_INVALID');
  return canary.assert(id,'BOOKING',{session,fence,expectedRevision});
 };
 // Active and screened calls retain their authority through owner Pause.
 // Commercial end, Stop AI, deleted account or operator admission removal does not.
 const stillEntitled=async(id,{session}={})=>{
  if(id!==businessId)return false;
  const owns=()=>!forwarded||dedicated.owns(id,session);
  const account=()=>commercialDb.collection('billingcommercialaccounts').findOne({businessId:id},{session});
  const barber=()=>Barber.findById(id).select('productType staffOnlyAccount accountDeletedAt aiMode').session(session||null).lean();
  const [owned,a,owner]=session?[await owns(),await account(),await barber()]:await Promise.all([owns(),account(),barber()]);
  return owned&&!!owner&&owner.productType==='individual'&&!owner.staffOnlyAccount&&!owner.accountDeletedAt&&owner.aiMode!==false&&
   !!a&&!a.debt&&commercial.service.usable(a);
 };
 const currentCall=async(parent)=>{
  if(c6&&!loan.open())return false;
  if(mobileRing&&!c6&&await readWalkthroughStep()!== (await db.collection('walkthroughmobilerings').findOne({_id:parent,businessId}))?.ordinal)return false;
  const [budget,usage]=await Promise.all([budgets.find(namespace,parent),calls.findOne({_id:parent,businessId,status:'RESERVED'})]);
  return !!budget&&budget.active&&budget.status!=='ENDED'&&!!usage&&await stillEntitled(businessId)&&!!await scope(businessId);
 };
 const baseRepository=createRetellRegistrationRepository({Model:Registration,canary,commercial:{
   ...commercial,authorizeVoice:async id=>{try{await scope(id);return await stillEntitled(id);}catch{return false;}}
  },now,readyCheck:()=>verifyDeclaredIndexes({Registration})});
 const repository={...baseRepository,async fenceCommercial(binding,session){
  if(mobileRing){
   const ring=await db.collection('walkthroughmobilerings').findOne({_id:binding.parentCallSid,businessId},{session});
   if(c6 ? !loan.open()||ring?.state!=='AI_CLAIMED' : !walkthroughBookingPermitted(walkthroughFinalStep,ring,await readWalkthroughStep(),await readWalkthroughHandoffOnly()))throw Object.assign(Error('CALL_NOT_AUTHORIZED'),{reasonCode:'CALL_NOT_AUTHORIZED'});
   // The fence and appointment commit use the same transaction. A failed
   // booking does not consume the slot; a second successful booking cannot.
   try{await db.collection('walkthroughbookingholds').insertOne({_id:c6?binding.parentCallSid:businessId,parentCallSid:binding.parentCallSid},{session});}
   catch(e){if(e?.code===11000)throw Object.assign(Error('CALL_NOT_AUTHORIZED'),{reasonCode:'CALL_NOT_AUTHORIZED'});throw e;}
  }
  await scope(binding.businessId,{session,fence:true,expectedRevision:binding.phaseAdmissionRevision??-1});
  if(!await stillEntitled(binding.businessId,{session}))throw Object.assign(Error('CALL_NOT_AUTHORIZED'),{reasonCode:'CALL_NOT_AUTHORIZED'});
  const owned=await calls.findOne({_id:binding.parentCallSid,businessId,status:'RESERVED'},{session});
  if(!owned)throw Object.assign(Error('CALL_NOT_AUTHORIZED'),{reasonCode:'CALL_NOT_AUTHORIZED'});
  const ownerFence=await Barber.collection.updateOne({_id:new Barber.base.Types.ObjectId(businessId),productType:'individual',
   staffOnlyAccount:{$ne:true},accountDeletedAt:null,aiMode:{$ne:false}},{$inc:{pilotVoiceBookingFence:1}},{session});
  if(ownerFence.matchedCount!==1)throw Object.assign(Error('CALL_NOT_AUTHORIZED'),{reasonCode:'CALL_NOT_AUTHORIZED'});
  const write=await commercialDb.collection('billingcommercialaccounts').updateOne({businessId,stopped:{$ne:true},serviceEndsAt:{$gt:now()}},
   {$inc:{pilotVoiceBookingFence:1}},{session});
  if(write.matchedCount!==1)throw Object.assign(Error('CALL_NOT_AUTHORIZED'),{reasonCode:'CALL_NOT_AUTHORIZED'});
 }};
 const guardedProvider={async registerPhoneCall(payload,options){
  const row=await Registration.findOne({businessId,attemptId:payload?.metadata?.glo_registration_attempt,status:'REGISTERING',
   agentId:heading.agentId,agentVersion:heading.agentVersion}).lean();
  if(!row||!await currentCall(row._id)||!await budgets.consume(row._id,row.attemptId,row.ownerEpoch))throw Error('PILOT_CALL_NOT_AUTHORIZED');
  if(c6||forwarded){
   // The registration already belongs to the authenticated inbound call. Always read its
   // owner again so an edit takes effect on the next handoff, including a return to Default.
   const owner=await Barber.findOne({_id:row.businessId,productType:'individual',staffOnlyAccount:{$ne:true},accountDeletedAt:null})
    .select('preferredLanguage receptionist.greeting receptionist.greetingMode').lean();
   const {greeting,greetingMode}=owner?.receptionist||{};
   if(!['en','es'].includes(owner?.preferredLanguage) || ![null,undefined,'custom','default'].includes(greetingMode)
     || typeof greeting!=='string' || !greeting.trim() || greeting.length>240)throw Error('C6_GREETING_UNAVAILABLE');
   if(row.language!==owner.preferredLanguage){
    const updated=await Registration.updateOne({_id:row._id,businessId:row.businessId,attemptId:row.attemptId,
     status:'REGISTERING',ownerEpoch:row.ownerEpoch},{$set:{language:owner.preferredLanguage}});
    if(updated.matchedCount!==1)throw Error('PILOT_CALL_NOT_AUTHORIZED');
   }
   payload={...payload,agent_override:{agent:openingAgent(owner.preferredLanguage),retell_llm:{begin_message:greeting}}};
  }
  const fresh=await repository.findByParentCallId(row._id);
  if(fresh?.status!=='REGISTERING'||fresh.ownerEpoch!==row.ownerEpoch||!await currentCall(row._id))throw Error('PILOT_CALL_NOT_AUTHORIZED');
  return provider.registerPhoneCall(payload,options);
 }};
 const resolveBusiness=async number=>number===did?{businessId}:null;
 const lifecycle=createRetellCallRegistration({enabled:true,repository,provider:guardedProvider,agentsByBusiness:{[businessId]:heading},
   twilio:auth,resolveBusiness,now,requireBridge:true,bridgeDurationSeconds:maxCallSeconds,bookingAllowed:true,canary,incomingPath:publicPaths.incoming});
 const handoff=createRetellSandboxHandoff({enabled:true,executionEnabled:true,businessId,budgetId:namespace,repository,budgets,
   lifecycle,twilioAuth:auth,resolveBusiness,now,callbackPaths:publicPaths,strictChild:true,admittedStillAuthorized:currentCall,audit:()=>{}});
 const body=express.urlencoded({extended:false,limit:'16kb',parameterLimit:80,inflate:false});
 const languages=id=>Barber.findById(id).select('preferredLanguage').lean();
 const ingress=express.Router();
 const bridge=async(res,parent,observed,lang)=>{
  let claimed=false;
  try{
   claimed=await budgets.claim({parentCallSid:parent,ownerEpoch:observed.ownerEpoch});
   if(!claimed)return reply(res,200,lang);
   const usage=await commercial.usage.reserve(businessId,parent);
   if(!usage.allowed)throw Error('PILOT_CALL_NOT_AUTHORIZED');
   const registered=await lifecycle.register({parentCallSid:parent,ownerEpoch:observed.ownerEpoch});
   if(!registered.registered)throw Error('PILOT_CALL_NOT_REGISTERED');
   const bound=await repository.findByParentCallId(parent),a=await commercial.service.repository.require(businessId);
   const seconds=Math.min(c6?loan.remainingSeconds():maxCallSeconds,maxCallSeconds,usage.seconds,Math.floor((+new Date(a.serviceEndsAt)-+now())/1000));
   if(seconds<30||bound?.providerCallId!==registered.callId||!await currentCall(parent))throw Error('PILOT_CALL_NOT_AUTHORIZED');
   const deadline=new Date(+now()+seconds*1000);
   if(!await budgets.reserve(parent,bound.ownerEpoch,deadline)||!await repository.reserveBridge(bound,now(),deadline))throw Error('PILOT_CALL_NOT_BOUND');
   const x=new twilio.twiml.VoiceResponse(),dial=x.dial({timeLimit:seconds,timeout:20,answerOnBridge:true,
    action:origin+publicPaths.complete,method:'POST'});
   dial.sip({url:origin+publicPaths.screen,method:'POST',statusCallback:origin+publicPaths.status,
    statusCallbackMethod:'POST',statusCallbackEvent:'answered completed'},`sip:${registered.callId}@sip.retellai.com`);
   x.say({language:lang==='es'?'es-MX':'en-US'},unavailableWords(lang));x.hangup();
   return res.type('text/xml').send(x.toString());
  }catch{
   if(claimed){
    try{await budgets.end(namespace,parent,now());await lifecycle.supersede({parentCallSid:parent,ownerEpoch:observed.ownerEpoch});
     const budget=await budgets.find(namespace,parent),r=await calls.findOne({_id:parent,businessId,status:'RESERVED'});
     if(r)await commercialDb.collection('billingusageholds').updateOne({_id:'pilot:'+parent},{$setOnInsert:{businessId,callId:parent,status:'RECONCILIATION_REQUIRED',
       reasonCode:budget?.registrationAttemptId?'PILOT_REGISTRATION_OR_BRIDGE_UNCERTAIN':'PILOT_UNDISPATCHED_RESERVATION_REVIEW'}},{upsert:true});
    }catch{/* no retry or financial assumption */}
   }
   return reply(res,200,lang);
  }
 };
 const mayAnswer=async parent=>await readRoute()&&(await commercial.service.answering.readBusiness(businessId,
  forwarded&&parent?await dedicated.observedForwarding(businessId,parent):undefined)).answeringEnabled;
 ingress.post(forwarded?'/api/voice/line-check/customer-fallback':c6?'/api/voice/loan/incoming':pilotVoicePaths.incoming,body,async(req,res)=>{
  if(!signed(req,publicPaths.incoming,auth)||req.body?.AccountSid!==accountSid||req.body?.Direction!=='inbound'||
     req.body?.To!==did||(req.body?.Called&&req.body.Called!==did)||req.body?.ParentCallSid||
     mobileRing&&req.body?.From!==walkthroughCaller)return reply(res,403);
  let lang='en';
  try{
   lang=(await languages(businessId))?.preferredLanguage==='es'?'es':'en';
   const step=mobileRing?await readWalkthroughIngressStep():null;
   if(forwarded&&!await dedicated.permitsFallback(businessId,req.body))return reply(res,403);
   if((mobileRing&&!step)||!await mayAnswer(req.body.CallSid))return reply(res,200,lang);
   if(process.env.GLO_JOURNEY_V1_ENABLED==='true'){
    const personal=await personalCallResponse(db,businessId,req.body.From);
    if(personal)return res.type('text/xml').send(personal);
   }
   const observed=await lifecycle.observeIncoming({params:req.body,signature:req.get('x-twilio-signature')});
   if(!observed.observed)return reply(res,200);
   if(!mobileRing)return bridge(res,req.body.CallSid,observed,lang);
   const xml=await mobileRing.start(req.body,observed.ownerEpoch,c6?undefined:step);
   return xml?res.type('text/xml').send(xml):res.sendStatus(204);
  }catch{return reply(res,200,lang);}
 });
 if(mobileRing)ingress.post(mobileResultPath,body,async(req,res)=>{
  if(!signed(req,pathPrefix+mobileResultPath,auth)||req.body?.AccountSid!==accountSid)return reply(res,403);
  let lang='en';
  try{
   const result=await mobileRing.finish(req.body);
   if(c6)await loan.recordResult(req.body,result);
   if(!result)return res.sendStatus(204);
   if(result.state!=='AI_CLAIMED'){
    await lifecycle.supersede({parentCallSid:result._id,ownerEpoch:result.ownerEpoch});
    return reply(res);
   }
   lang=(await languages(businessId))?.preferredLanguage==='es'?'es':'en';
   const policy=c6?'BOOKING_ALLOWED':walkthroughFallbackPolicy(walkthroughFinalStep,result.ordinal,result.dialStatus,await readWalkthroughHandoffOnly());
   if((c6?!loan.open():await readWalkthroughStep()!==result.ordinal)||policy==='DENY'||!await mayAnswer()){
    await lifecycle.supersede({parentCallSid:result._id,ownerEpoch:result.ownerEpoch});
    return reply(res,200,lang);
   }
   if(policy!=='BOOKING_ALLOWED'){
    const updated=await Registration.updateOne({_id:result._id,businessId,ownerEpoch:result.ownerEpoch,status:'OBSERVED'},{$set:{bookingAllowed:false}});
    if(updated.matchedCount!==1)return reply(res,200,lang);
   }
   return bridge(res,result._id,result,lang);
  }catch{return reply(res,200,lang);}
 });
 for(const kind of ['screen','status','complete'])ingress.post(pilotVoicePaths[kind],body,async(req,res)=>{
  if(!signed(req,publicPaths[kind],auth)||req.body?.AccountSid!==accountSid)return reply(res,403);
  const result=await handoff.webhook(req,kind);
  if(forwarded&&result.status===200){
   const p=req.body;
   if(kind==='complete'&&p.DialCallStatus==='completed')await budgets.releaseCompleted(p.CallSid,p.DialCallSid);
   if(kind==='status'&&p.CallStatus==='completed')await budgets.releaseCompleted(p.ParentCallSid,p.CallSid);
  }
  if(kind==='complete'&&result.status===200&&['no-answer','busy','failed','canceled'].includes(req.body.DialCallStatus)){
   const parent=req.body.CallSid,r=await calls.findOne({_id:parent,businessId,status:'RESERVED'});
   if(r)await commercialDb.collection('billingusageholds').updateOne({_id:'pilot:'+parent},{$setOnInsert:{businessId,callId:parent,
    status:'RECONCILIATION_REQUIRED',reasonCode:'PILOT_BRIDGE_UNSETTLED'}},{upsert:true});
   return reply(res,200,(await languages(businessId))?.preferredLanguage==='es'?'es':'en');
  }
  return res.status(result.status).type('text/xml').send(result.twiml);
 });
 const bookingDependencies={BarberModel:Barber,AppointmentModel:Appointment,ProposalModel:Proposal,atomicOptions:{mongooseConnection:connection,startSession:()=>connection.startSession(),
  ScheduleFenceModel:Fence,StaffCalendarModel:Calendar},defaultCountry:'US',
  audit:()=>{}};
 let ingester;
 const tools=mountRetellReadOnlyTools(ingress,{config:{enabled:true,signingKey,allowedBusinessIds:[businessId],includeCallCapabilities:!!mobileRing||forwarded},
  registration:{repository,lifecycle},models:{BarberModel:Barber,AppointmentModel:Appointment},now,audit:()=>{},
  booking:{enabled:true,dependencies:bookingDependencies},transcripts:{async ingest(event){
   const call=event?.call;
   if(!['call_ended','call_analyzed'].includes(event?.event))return;
   const r=await Registration.findOne({providerCallId:call?.call_id,businessId,agentId:heading.agentId,agentVersion:heading.agentVersion}).lean();
   if(!r||!r.bridgeScreenedAt)return;
   const usage=async()=>{
    const settled=await ingestCommercialRetell({commercial,repository,event});
    const used=await calls.findOne({_id:r._id,businessId,status:'SETTLED'});
    if(settled?.status!=='RECONCILIATION_REQUIRED'&&used)await commercialDb.collection('billingusageholds').updateOne(
     {_id:'pilot:'+r._id,businessId},{$set:{status:'RESOLVED_BY_PROVIDER_EVENT'}});
   };
   const history=async()=>{
    if(config.transcripts!==true)return;
    ingester??=import('./TranscriptIngestion.js').then(m=>new m.RetellTranscriptIngestion({VoiceCallRecordModel:VoiceRecord,
      ReceiptModel:Receipt,repository,retentionDays:config.transcriptDays,notifyOwner:forwarded,now}));
    return (await ingester).ingest(event);
   };
   // Keep authentic history independent of usage settlement. If one fails, the
   // signed callback can retry both idempotent operations with no new booking.
   const results=await Promise.allSettled([usage(),history()]);
   if(results.some(x=>x.status==='rejected'))throw Error('POST_CALL_PERSISTENCE_UNAVAILABLE');
  }}});
 if(!tools.enabled)throw Error('PILOT_VOICE_TOOLS_REQUIRED');
 app.use(ingress);
 const priorEnvironment=commercial.service.answering.environment;
 if(!forwarded)commercial.service.answering.environment=async(id,{session,fence=false}={})=>{
  if(c6&&id!==businessId)return priorEnvironment(id,{session,fence});
  if(c6&&!loan.open())return {allowed:false,codes:['C6_WINDOW_CLOSED'],fallback:'UNAVAILABLE_HANGUP'};
  try{await scope(id,{session,fence});return {allowed:true,codes:[],fallback:'UNAVAILABLE_HANGUP'};}
  catch{return {allowed:false,codes:['PILOT_BUSINESS_ADMISSION_REQUIRED'],fallback:'UNAVAILABLE_HANGUP'};}
 };
 return Object.freeze({verified:true,scope:'INDEPENDENT_CUSTOMER_INGRESS',seconds:maxCallSeconds,concurrency:1});
}
