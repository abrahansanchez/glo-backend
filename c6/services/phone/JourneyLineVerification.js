import {Router} from 'express';
import {createHash} from 'node:crypto';
import {journeyCalendarProgress} from '../journeyCalendarProgress.js';
import {coveredForwarding,supportedForwarding} from './JourneyForwarding.js';
import {allCallMethod} from './AllCallForwarding.js';
import {forwardingFacts} from './ForwardingConfirmation.js';
import {carrierReceiptReader} from './JourneyCarrierReceipts.js';

// Project the latest guided observation for this exact configuration into legacy phone reads.
export async function guidedForwardingView(db,owner,line){
 const facts=lineBinding(owner,line,'activation');
 if(!facts.configured||!facts.bridgeNumber)return owner;
 const probe=await db.collection('journeylineprobes').findOne({ownerId:String(owner._id),guided:true,revision:facts.revision,
  // An unsuccessful or pending restoration does not establish direct ringing.
  $or:[{direction:'activation'},{direction:'restoration',state:'VERIFIED'}],
  providerSid:line.providerSid,publicNumber:facts.publicNumber,bridgeNumber:facts.bridgeNumber},{sort:{createdAt:-1,_id:-1}});
 if(!probe)return owner;
 const verified=probe.direction==='activation'&&probe.state==='VERIFIED'&&probe.evidenceMode==='CARRIER_OBSERVED'&&
  probe.callId&&probe.outboundSid&&probe.verifiedAt;
 return {...(owner.toObject?owner.toObject():owner),forwardingStatus:verified?'verified':'not_started',
  ...(probe.direction==='restoration'?{forwardingOwnerConfirmation:null}:{}),
  forwardingVerifiedAt:verified?probe.verifiedAt:null,verificationWindowExpiresAt:null};
}

export function lineBinding(owner,line,direction){
 if(!owner||owner.accountDeletedAt)return {};
 const forwarded=forwardingFacts(owner,line);
 if(forwarded.configured)return {...forwarded,publicNumber:owner.forwardFromNumber,bridgeNumber:line.phoneNumber};
 if(direction!=='activation'||owner.numberStrategy!=='new_number'||(owner.phoneNumberStrategy&&owner.phoneNumberStrategy!=='new_number')||
    !line?._id||String(line.barberId)!==String(owner._id)||line.role!=='inbound_routing'||line.status!=='assigned'||
    !line.providerSid||line.providerSid!==owner.inboundRoutingSid||line.numberKey!==line.phoneNumber||
    !/^\+[1-9]\d{7,14}$/.test(line.phoneNumber)||line.phoneNumber!==owner.inboundRoutingNumber||owner.pendingInboundRoutingNumber)return {};
 const revision=createHash('sha256').update(JSON.stringify([String(line._id),String(owner._id),line.providerSid,line.phoneNumber,line.assignedAt,line.updatedAt])).digest('hex');
 return {configured:true,revision,publicNumber:line.phoneNumber,bridgeNumber:null};
}

// Only the server-side transport can observe a network path. Handset reports,
// dialer returns and a missing bridge callback cannot settle a probe.
export function lineVerificationRoutes({Barber,Assignment,receiptReader}){
 const router=Router();
 let configuredReader=receiptReader;
 function readOnlyObserver(db){
  if(!configuredReader && process.env.GLO_JOURNEY_CARRIER_RECEIPT_PUBLIC_KEY){
   configuredReader=carrierReceiptReader({db,publicKey:process.env.GLO_JOURNEY_CARRIER_RECEIPT_PUBLIC_KEY,
    issuer:process.env.GLO_JOURNEY_CARRIER_RECEIPT_ISSUER,audience:process.env.GLO_JOURNEY_CARRIER_RECEIPT_AUDIENCE});
  }
  return configuredReader;
 }
 const handle=(start,guidance=false)=>async(q,r)=>{
  r.set('Cache-Control','no-store');
  const id=String(q.user._id),direction=q.params.direction;
  if(!['activation','restoration'].includes(direction)||q.user.staffOnlyAccount||q.user.productType!=='individual')return r.sendStatus(403);
  try{
   const owner=await Barber.findById(id).lean(),line=await Assignment.findOne({barberId:id,role:'inbound_routing'}).lean();
   const facts=lineBinding(owner,line,direction);
   if(!facts.configured)return r.status(409).json({code:'FORWARDING_CONFIGURATION_REQUIRED'});
   const db=Barber.db.db;
   const choice=await db.collection('journeynumberchoices').findOne({_id:id});
   const keep=choice?.selected?.strategy==='forward_existing'?choice.selected:null;
   if(keep){
    if(guidance&&!coveredForwarding(keep))return r.status(409).json({code:'FORWARDING_MODE_UNSUPPORTED',action:{label:'Get setup help'}});
    const commercial=q.app.locals.commercialBilling?.service;
    const account=await commercial?.repository.account(id);
    const bound=account?.journeyLine;
    if(!bound||String(bound.assignmentId)!==String(line._id)||bound.providerSid!==line.providerSid||bound.publicNumber!==keep.publicNumber||
       bound.phoneNumber!==keep.number||bound.simRef!==keep.simRef||owner.forwardingCarrier!==keep.carrier||
       facts.publicNumber!==keep.publicNumber||facts.bridgeNumber!==keep.number||
       (guidance&&(bound.mode!==keep.mode||bound.carrier!==keep.carrier)))
     return r.status(409).json({code:'FORWARDING_CONFIGURATION_CHANGED'});
    if(direction==='activation'&&(start||guidance)){
     if(!['TRIALING','ACTIVE'].includes(account.status)||!supportedForwarding(keep,commercial.now()))
      return r.status(409).json({code:'FORWARDING_ACTIVATION_UNAVAILABLE'});
     const progress=await journeyCalendarProgress(db,id);
     if(progress.nextAction.type!=='CHECK_DEVICE_REGISTRATION')return r.status(409).json({code:'JOURNEY_SETUP_INCOMPLETE'});
    }
   }
   if(guidance){
    if(!keep)return r.status(409).json({code:'KEEP_NUMBER_REQUIRED'});
    if(direction==='activation'&&!await db.collection('journeyvoicedevices').findOne({ownerId:id,state:'SDK_REGISTERED',credential:await q.app.locals.journeyVoiceCredential?.(id)??process.env.TWILIO_PUSH_CREDENTIAL_SID,expiresAt:{$gt:new Date()}}))
     return r.status(409).json({code:'DEVICE_REGISTRATION_REQUIRED'});
    const synthetic=process.env.NODE_ENV!=='production'||process.env.GLO_ALLOW_REAL_PHONE_SETUP!=='true';
    const latest=await db.collection('journeylineprobes').findOne({ownerId:id,revision:facts.revision},{sort:{createdAt:-1,_id:-1}});
    const probeState=latest?.direction===direction?latest.state:'NOT_STARTED';
    if(q.app.locals.guidedLineRequired&&!q.app.locals.guidedLineTransport)return r.status(503).json({code:'GUIDED_LINE_NOT_CONFIGURED',retryAllowed:true});
    if(keep.mode==='BUSY_NO_REPLY'){
     const target=keep.number.slice(1),enable=direction==='activation';
     const commands=enable?['**61*'+target+'#','**67*'+target+'#']:['##61#','##67#'];
     return r.json({data:{direction,carrier:keep.carrier,mode:keep.mode,publicNumber:keep.publicNumber,
      bridgeNumber:keep.number,simRef:keep.simRef,commands,
      ...(enable?{action:{label:'Enable forwarding',enabled:true,command:commands[0],commands}}:{}),
      onRing:'LET_ORIGINAL_SIM_RING_OUT',openingDialerVerifiesForwarding:false,
      nextAction:{method:'POST',path:'/api/phone/verification/'+direction}}});
    }
    const method=allCallMethod(keep,direction);
    if(!method)return r.status(409).json({code:'FORWARDING_MODE_UNSUPPORTED',action:{label:'Get setup help'}});
    const enable=direction==='activation';
    const live=q.app.locals.guidedLineTransport?.evidenceMode==='CARRIER_OBSERVED'||!synthetic;
    return r.json({data:{direction,publicNumber:keep.publicNumber,bridgeNumber:keep.number,carrier:keep.carrier,mode:keep.mode,simRef:keep.simRef,
     ...method,iphoneInput:method.method==='DIAL'?{type:'COPY_TO_PHONE_KEYPAD',value:method.commands[0]}:
      enable?{type:'COPY_TO_FORWARD_TO',value:keep.number}:{type:'TOGGLE_OFF'},
     action:{label:enable?'Enable forwarding':'Disable forwarding',enabled:live,command:method.commands[0]??null,commands:method.commands},
     legacyRules:!enable&&keep.previousMode==='BUSY_NO_REPLY'&&keep.carrier==='T_MOBILE_US'?
      [{condition:'NO_REPLY',command:'##61#'},{condition:'BUSY',command:'##67#'}]:[],
     nextAction:{method:probeState==='PENDING'?'GET':'POST',path:'/api/phone/verification/'+direction},openingDialerVerifiesForwarding:false}});
   }
   const store=db.collection('journeylineprobes');
   const key=q.get('Idempotency-Key');
   const operationId=createHash('sha256').update(JSON.stringify([id,facts.revision,direction,q.get('Idempotency-Key')])).digest('hex');
   if((key||start)&&!/^[A-Za-z0-9_-]{16,128}$/.test(key||''))return r.status(400).json({code:'IDEMPOTENCY_KEY_REQUIRED'});
   const query={_id:operationId,ownerId:id,revision:facts.revision,direction};
   let row=key?await store.findOne(query):await store.findOne({ownerId:id,revision:facts.revision,direction},{sort:{createdAt:-1,_id:-1}});
   const transport=q.app.locals.journeyLoanOwner===id?q.app.locals.journeyLoanObserver:q.app.locals.journeyLineVerification;
   if(!row&&start){
    if(!transport)return r.status(503).json({code:'LINE_VERIFICATION_UNAVAILABLE'});
    if(direction==='activation'&&!await Barber.db.db.collection('journeyvoicedevices').findOne({ownerId:id,state:'SDK_REGISTERED',credential:await q.app.locals.journeyVoiceCredential?.(id)??process.env.TWILIO_PUSH_CREDENTIAL_SID,expiresAt:{$gt:new Date()}}))
     return r.status(409).json({code:'DEVICE_REGISTRATION_REQUIRED'});
    row=await store.findOneAndUpdate(query,{$setOnInsert:{publicNumber:facts.publicNumber,bridgeNumber:facts.bridgeNumber,
     providerSid:line.providerSid,...(keep?{carrier:keep.carrier,mode:keep.mode,simRef:keep.simRef}:{}),state:'PENDING',createdAt:new Date()}},{upsert:true,returnDocument:'after'});
   }
   if(!row)return r.status(404).json({code:'PROBE_NOT_FOUND'});
   if(row.state==='PENDING'){
    // The adapter must durably deduplicate operationId even on a lost reply.
    if(start && transport)await transport.startOnce(row);
    let observer=readOnlyObserver(db);
    let proof=await observer?.observe(row);
    if(!proof && transport){
     observer=transport;
     proof=await transport.observe(row);
    }
    const evidenceMode=observer?.evidenceMode;
    if(proof?.operationId===row._id&&proof.ownerId===id&&proof.dialedNumber===row.publicNumber&&proof.revision===facts.revision&&
       ['SIMULATED','CARRIER_OBSERVED'].includes(evidenceMode)&&
       proof.direction===direction&&(!keep||(proof.simRef===keep.simRef&&proof.carrier===keep.carrier&&proof.mode===keep.mode))&&typeof proof.callId==='string'&&proof.callId.length&&
       (direction==='activation'?proof.destinationSid===line.providerSid&&proof.nativeRinging===true:
        proof.directCarrierRinging===true&&proof.answeredOnOriginalLine===true&&
         (keep?.mode!=='UNCONDITIONAL'||proof.receivedAtBridge===false))){
     const latest=await Barber.findById(id).lean(),assignment=await Assignment.findOne({barberId:id,role:'inbound_routing'}).lean();
     if(lineBinding(latest,assignment,direction).revision!==facts.revision||keep&&latest.forwardingCarrier!==keep.carrier)return r.status(409).json({code:'FORWARDING_CONFIGURATION_CHANGED'});
     // One provider call can settle only one probe, including after a lost reply.
     const callKey=createHash('sha256').update(JSON.stringify([evidenceMode,id,proof.callId])).digest('hex');
     const claim=await db.collection('journeylinecallevidence').findOneAndUpdate({_id:callKey},
      {$setOnInsert:{operationId:row._id}},{upsert:true,returnDocument:'after'});
     if(claim.operationId!==row._id)return r.status(202).json({data:{
      operationId:row._id,direction,state:'PENDING',reasonCode:'OBSERVATION_ALREADY_USED',verifiedAt:null,evidenceMode:null}});
     const evidence={state:'VERIFIED',verifiedAt:new Date(),callId:proof.callId,evidenceMode};
     if(proof.receiptDigest){evidence.receiptDigest=proof.receiptDigest;evidence.observedAt=new Date(proof.observedAt);}
     // The first accepted observation remains the durable verification receipt.
     const filter={...query,_id:row._id};
     row=await store.findOneAndUpdate({...filter,state:'PENDING'},{$set:evidence},{returnDocument:'after'})||await store.findOne(filter);
    }
   }
   return r.status(row.state==='VERIFIED'?200:202).json({data:{operationId:row._id,direction,state:row.state,verifiedAt:row.verifiedAt||null,
    evidenceMode:row.evidenceMode||(row.state==='VERIFIED'?'UNCLASSIFIED':null),observedAt:row.observedAt||null}});
  }catch{return r.status(503).json({code:'LINE_VERIFICATION_UNAVAILABLE'});}
 };
 router.get('/verification/:direction/guidance',handle(false,true));
 router.post('/verification/:direction',handle(true));
 router.get('/verification/:direction',handle(false));
 return router;
}
