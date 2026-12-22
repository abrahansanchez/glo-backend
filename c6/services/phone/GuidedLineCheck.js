import {recordSweep} from '../hostedHealth.js';
import {createHash,randomInt} from 'node:crypto';
import {lineBinding} from './JourneyLineVerification.js';
import {mountRestorationCheck} from './RestorationCheck.js';
import {journeyCalendarProgress} from '../journeyCalendarProgress.js';
import {Types} from 'mongoose';

const sid=s=>/^CA[0-9a-f]{32}$/i.test(s||'');
const path='/api/phone/verification/activation';
export async function mountGuidedLineCheck(app,{Barber,Assignment,protect,transport,now=()=>new Date(),reconcileIntervalMs=transport?.guidedProviderSids?2500:10000}){
 const db=Barber.db.db,rows=db.collection('journeylineprobes');
 await rows.createIndex({ownerId:1,revision:1,direction:1},{unique:true,partialFilterExpression:{guidedActive:true}});
 function send(r,row,method){
  const state=row.state,verified=state==='VERIFIED';
  return r.status(verified?200:state==='FAILED'?(method==='GET'?200:409):202).json({data:{
   operationId:row._id,state,reasonCode:row.reasonCode||null,retryAllowed:state==='FAILED',
   dialedNumber:row.publicNumber,forwardingVerified:verified&&!!row.bridgeNumber,aiAnswered:verified,
   evidenceMode:row.evidenceMode||null,nextAction:verified?{type:'READY',method:'GET',path:'/api/booking/v1/businesses/'+row.ownerId+'/dashboard'}:
    {type:state==='FAILED'?'RETRY_LINE_CHECK':'CHECK_LINE_STATUS',method:state==='FAILED'?'POST':'GET',path}
  }});
 }
 async function handle(q,r){
  r.set('Cache-Control','no-store');
  try{
   const owner=q.user,id=String(owner._id);
   if(owner.productType!=='individual'||owner.staffOnlyAccount||owner.accountDeletedAt)return r.sendStatus(403);
   const line=await Assignment.findOne({barberId:owner._id,role:'inbound_routing'}).lean(),facts=lineBinding(owner,line,'activation');
   const billing=await app.locals.commercialBilling.service.repository.account(id),bound=billing?.journeyLine;
   if(!facts.configured||!bound||bound.providerSid!==line.providerSid||String(bound.assignmentId)!==String(line._id)||
    bound.phoneNumber!==line.phoneNumber||facts.bridgeNumber&&bound.publicNumber!==facts.publicNumber||
    !['TRIALING','ACTIVE'].includes(billing.status))return r.status(409).json({code:'LINE_BINDING_REQUIRED'});
   const scope={ownerId:id,revision:facts.revision,direction:'activation',guided:true},start=q.method==='POST',key=q.get('Idempotency-Key');
   if(start&&(!/^[A-Za-z0-9_-]{16,128}$/.test(key||'')||Object.keys(q.body||{}).length))return r.status(400).json({code:'INVALID_LINE_CHECK_REQUEST'});
   const operationId=start?createHash('sha256').update(JSON.stringify([id,facts.revision,key])).digest('hex'):null;
   let row=operationId&&await rows.findOne({...scope,_id:operationId})||await rows.findOne({...scope,...(start?{guidedActive:true}:{})},{sort:{createdAt:-1}});
   if(!row){
    if(!start)return r.status(404).json({code:'PROBE_NOT_FOUND'});
    if((await journeyCalendarProgress(db,id)).nextAction.type!=='CHECK_DEVICE_REGISTRATION')return r.status(409).json({code:'JOURNEY_SETUP_INCOMPLETE'});
    if(!await db.collection('journeyvoicedevices').findOne({ownerId:id,state:'SDK_REGISTERED',credential:await app.locals.journeyVoiceCredential?.(id)??process.env.TWILIO_PUSH_CREDENTIAL_SID,expiresAt:{$gt:now()}}))return r.status(409).json({code:'DEVICE_REGISTRATION_REQUIRED'});
    if(!transport||!await transport.authorized({ownerId:id,line,publicNumber:facts.publicNumber,bridgeNumber:facts.bridgeNumber}))return r.status(503).json({code:'GUIDED_LINE_NOT_CONFIGURED',retryAllowed:true});
    if(transport?.verificationCallerAvailable&&!await transport.verificationCallerAvailable())return r.status(503).json({code:'VERIFICATION_CALLER_UNAVAILABLE',retryAllowed:true});
    row={...scope,_id:operationId,guidedActive:true,state:'PENDING',createdAt:now(),expiresAt:new Date(+now()+180000),
     publicNumber:facts.publicNumber,bridgeNumber:facts.bridgeNumber,providerSid:line.providerSid,
     ...(facts.bridgeNumber?{simRef:bound.simRef,carrier:bound.carrier,mode:bound.mode}:{}),
     challenge:String(randomInt(10000000,100000000))};
    try{await rows.insertOne(row);}catch(e){if(e.code!==11000)throw e;const winner=await rows.findOne({...scope,guidedActive:true})||await rows.findOne({_id:operationId});if(!winner)throw e;return send(r,winner,q.method);}
    // Only the insert winner dials. An ambiguous dispatch waits for signed evidence or timeout.
    try{const outbound=await transport.dial(row);if(sid(outbound))await rows.updateOne({_id:operationId,state:'PENDING'},{$set:{outboundSid:outbound}}); }catch(error){
     if(error.status>=400&&error.status<500)await rows.updateOne({_id:operationId,state:'PENDING'},{$set:{state:'FAILED',guidedActive:false,reasonCode:'CALL_DISPATCH_REJECTED'}});
    }
    row=await rows.findOne({_id:operationId});
   }
   if(row.state==='PENDING')row=await settle(row);
   return send(r,row,q.method);
  }catch{return r.status(503).json({code:'LINE_VERIFICATION_UNAVAILABLE'});}
 }
 async function settle(row){
    const proof=row.outboundSid&&row.callId&&sid(row.callId)&&await db.collection('voicecallrecords').findOne({barberId:new Types.ObjectId(row.ownerId),callSid:row.callId,finalized:true,
     'metadata.provider':'retell','metadata.providerCallId':{$type:'string'},turns:{$elemMatch:{role:'assistant',text:{$regex:/\S/}}}},{projection:{_id:1}});
    let observed=proof;
    if(!observed&&row.callId&&row.outboundSid&&transport?.observed){
     try{observed=await transport.observed(row);}catch{/* An unavailable provider read stays pending until the evidence deadline. */}
    }
    let update=observed?{state:'VERIFIED',verifiedAt:now(),evidenceMode:transport?.evidenceMode}:null;
    // The deadline closes pairing. A matched call may finish and publish its transcript later.
    const evidenceDeadline=+row.expiresAt+(row.callId&&transport?.observed?180000:0);
    if(!update&&evidenceDeadline<=+now())update={state:'FAILED',guidedActive:false,reasonCode:!row.outboundSid?'CALL_DISPATCH_UNCONFIRMED':row.callId?'AI_ANSWER_NOT_OBSERVED':row.uncorrelatedInbound?'FORWARDED_CALL_CORRELATION_INCONCLUSIVE':'LINE_DID_NOT_REACH_GLO'};
    if(update)row=await rows.findOneAndUpdate({_id:row._id,state:'PENDING',callId:row.callId??null,outboundSid:row.outboundSid??null},{$set:update,$unset:{challenge:1,phrase:1}},{returnDocument:'after'})||await rows.findOne({_id:row._id});
    return row;
 }
 app.route(path).get(protect,handle).post(protect,handle);
 if(transport?.dialRestoration)mountRestorationCheck(app,{Barber,Assignment,protect,transport,now});
 if(transport?.guidedProviderSid){
  let busy=false;
  const tick=async()=>{
   if(busy)return;
   busy=true;
   try{
    const pending=rows.find({guided:true,direction:'activation',providerSid:transport.guidedProviderSids?{$in:await transport.guidedProviderSids()}:transport.guidedProviderSid,state:'PENDING',guidedActive:true,
     $or:[{callId:{$type:'string'}},{expiresAt:{$lte:now()}}]});
    for await(const probe of pending)await settle(probe);
    recordSweep('guided',true);
   }catch{recordSweep('guided',false);console.error('GUIDED_ACTIVATION_RECONCILIATION_RETRY');}
   finally{busy=false;}
  };
  transport.reconcilePending=tick;
  const timer=setInterval(tick,reconcileIntervalMs);timer.unref();
  void tick();
  return {tick,close:()=>clearInterval(timer)};
 }
}
