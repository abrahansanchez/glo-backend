import {createHash} from 'node:crypto';
import {Types} from 'mongoose';
import {lineBinding} from './JourneyLineVerification.js';

export function mountRestorationCheck(app,{Barber,Assignment,protect,transport,now=()=>new Date()}){
 const rows=Barber.db.db.collection('journeylineprobes'),path='/api/phone/verification/restoration';
 function send(r,row){
  const state=row.state,verified=state==='VERIFIED',failed=state==='FAILED';
  return r.status(verified?200:failed?409:202).json({data:{operationId:row._id,state,reasonCode:row.reasonCode??null,
   directRingingVerified:verified,verifiedAt:verified?row.verifiedAt??null:null,ownerConfirmed:!!row.ownerConfirmed,evidenceMode:row.evidenceMode??null,retryAllowed:failed,
   nextAction:verified?{type:'VIEW_EXIT_RECEIPT',method:'GET',path:'/api/billing/exit-receipt'}:failed?
    {type:'RETRY_LINE_CHECK',method:'POST',path}:row.reasonCode==='CONFIRM_ORIGINAL_SIM'?
    {type:'CONFIRM_ORIGINAL_SIM',method:'POST',path:path+'/confirm'}:{type:'CHECK_LINE_STATUS',method:'GET',path}}});
 }
 async function handle(q,r){
  r.set('Cache-Control','no-store');
  try{
   const owner=q.user,id=String(owner._id);
   if(owner.productType!=='individual'||owner.staffOnlyAccount||owner.accountDeletedAt)return r.sendStatus(403);
   const line=await Assignment.findOne({barberId:owner._id,role:'inbound_routing'}).lean();
   const facts=lineBinding(owner,line,'restoration'),account=await app.locals.commercialBilling.service.repository.account(id),bound=account?.journeyLine;
   if(!facts.configured||!facts.bridgeNumber||!bound||bound.publicNumber!==facts.publicNumber||
    bound.phoneNumber!==facts.bridgeNumber||bound.providerSid!==line.providerSid||String(bound.assignmentId)!==String(line._id))
    return r.status(409).json({code:'FORWARDING_CONFIGURATION_CHANGED'});
   const scope={ownerId:id,revision:facts.revision,direction:'restoration',guided:true};
   const confirm=q.path.endsWith('/confirm'),start=q.method==='POST'&&!confirm,key=q.get('Idempotency-Key');
   if(start&&(!/^[A-Za-z0-9_-]{16,128}$/.test(key||'')||Object.keys(q.body||{}).length))return r.status(400).json({code:'INVALID_LINE_CHECK_REQUEST'});
   if(confirm&&(!/^[a-f0-9]{64}$/.test(q.body?.operationId||'')||typeof q.body?.answeredOnOriginalSIM!=='boolean'))
    return r.status(400).json({code:'INVALID_LINE_CONFIRMATION'});
   const op=start?createHash('sha256').update(JSON.stringify([id,facts.revision,'restoration',key])).digest('hex'):q.body?.operationId;
   let row=op&&await rows.findOne({...scope,_id:op});
   if(!row&&!confirm)row=await rows.findOne({...scope,...(start?{guidedActive:true}:{})},{sort:{createdAt:-1,order:-1}});
   if(!row&&!start)return r.status(404).json({code:'PROBE_NOT_FOUND'});
   if(!row){
    if(transport?.verificationCallerAvailable&&!await transport.verificationCallerAvailable())return r.status(503).json({code:'VERIFICATION_CALLER_UNAVAILABLE',retryAllowed:true});
    row={...scope,_id:op,order:new Types.ObjectId(),createdAt:now(),expiresAt:new Date(+now()+300000),state:'PENDING',guidedActive:true,
     publicNumber:facts.publicNumber,bridgeNumber:facts.bridgeNumber,simRef:bound.simRef,carrier:bound.carrier,mode:bound.mode,providerSid:line.providerSid};
    try{await rows.insertOne(row);}catch(e){if(e.code!==11000)throw e;
     const winner=await rows.findOne({...scope,guidedActive:true})||await rows.findOne({...scope,_id:op});if(!winner)throw e;return send(r,winner);}
    try{const sid=await transport.dialRestoration(row);if(/^CA[0-9a-f]{32}$/i.test(sid))await rows.updateOne({_id:op},{$set:{outboundSid:sid}}); }catch(error){
     if(error.status>=400&&error.status<500)await rows.updateOne({_id:op,state:'PENDING'},{$set:{state:'FAILED',guidedActive:false,reasonCode:'CALL_DISPATCH_REJECTED'}});
    }
    row=await rows.findOne({_id:op});
   }
   if(row.state!=='PENDING')return send(r,row);
   const pending={_id:row._id,state:'PENDING',restorationInboundSid:row.restorationInboundSid??null};
   let observed=null;
   try{if(row.outboundSid)observed=await transport.restorationEvidence(row);}catch{}
   let change={};
   if(observed==='FORWARDED')change={state:'FAILED',reasonCode:'CALL_REACHED_GLO'};
   else if(+row.expiresAt<=+now())change={state:'FAILED',reasonCode:'DIRECT_RING_INCONCLUSIVE'};
   else if(observed==='ANSWERED_NO_INBOUND'){
    if(confirm&&!q.body.answeredOnOriginalSIM)change={state:'FAILED',reasonCode:'ORIGINAL_SIM_NOT_CONFIRMED'};
    else if(confirm)change={state:'VERIFIED',ownerConfirmed:true,verifiedAt:now(),evidenceMode:transport.evidenceMode,callId:row.outboundSid,reasonCode:null};
    else change={reasonCode:'CONFIRM_ORIGINAL_SIM'};
   }
   if(!observed&&row.reasonCode==='CONFIRM_ORIGINAL_SIM'&&!change.state)change.reasonCode=null;
   if(change.state)change.guidedActive=false;
   if(Object.keys(change).length)await rows.updateOne(pending,{$set:change});
   return send(r,await rows.findOne({_id:row._id}));
  }catch{return r.status(503).json({code:'LINE_VERIFICATION_UNAVAILABLE'});}
 }
 app.route(path).get(protect,handle).post(protect,handle);
 app.post(path+'/confirm',protect,handle);
}
