import {recordSweep} from '../../services/hostedHealth.js';
import {protectedLines} from '../../services/phone/protectedLines.js';
﻿import {ObjectId} from 'mongodb';
import {reconcileJourneyRelease} from '../../services/phone/JourneyNumberRelease.js';

const jobs='journeynumberreleases';
const active=['assigned','retained'];
const neutral=value=>value==null||['NONE','draft','rejected'].includes(value);

export function forwardingCloseout({db,mongo,client,accountSid,incoming,protectedNumbers,now=()=>new Date()}){
 protectedNumbers=[...new Set([...protectedNumbers,protectedLines().borrowedLine])];
 const collection=name=>db.collection(name);
 async function evidence(job,session){
  const opts={session};
  if(job.strategy!=='forward_existing'||protectedNumbers.includes(job.phoneNumber)||!ObjectId.isValid(job.businessId)||
   !/^PN[0-9a-f]{32}$/i.test(job.providerSid)||!(job.serviceEnd instanceof Date)||job.serviceEnd>now()||
   !(job.releaseAt instanceof Date)||+job.releaseAt!==+job.serviceEnd+6*86400000)return null;
  const id=new ObjectId(job.businessId);
  const line=await collection('phonenumberassignments').findOne({_id:job.assignmentId,barberId:id,role:'inbound_routing',
   provider:'twilio',providerSid:job.providerSid,numberKey:job.phoneNumber,phoneNumber:job.phoneNumber,status:{$in:active}},opts);
  const account=await collection('billingcommercialaccounts').findOne({businessId:job.businessId,status:'ENDED',stripeSubscriptionId:job._id,
   serviceEndsAt:job.serviceEnd,'journeyLine.assignmentId':job.assignmentId,'journeyLine.phoneNumber':job.phoneNumber,
   'journeyLine.providerSid':job.providerSid,'journeyLine.publicNumber':job.publicNumber},opts);
  const choice=await collection('journeynumberchoices').findOne({_id:job.businessId,forwardingInventoryKey:job.phoneNumber},opts);
  const saved=choice?.selected||choice?.closedForwardingSelection;
  if(!line||!account||!saved||saved.number!==job.phoneNumber||saved.publicNumber!==job.publicNumber||saved.strategy!=='forward_existing')return null;
  const op=await collection('c6forwardingpurchases').findOne({ownerId:job.businessId,number:job.phoneNumber,providerSid:job.providerSid,
   publicNumber:job.publicNumber,optionId:saved.optionId,state:'ROUTED',marker:'Glo C6 '+saved.optionId},opts);
  const probe=await collection('journeylineprobes').findOne({ownerId:job.businessId,bridgeNumber:job.phoneNumber,
   purpose:{$ne:'ENGINEERING_TIMING'},guided:true},{session,sort:{createdAt:-1,order:-1}});
  if(!op||probe?.direction!=='restoration'||probe.state!=='VERIFIED'||probe.publicNumber!==job.publicNumber||
   probe.providerSid!==job.providerSid||probe.ownerConfirmed!==true||probe.evidenceMode!=='CARRIER_OBSERVED'||
   !/^CA[0-9a-f]{32}$/i.test(probe.outboundSid)||probe.callId!==probe.outboundSid||
   ['simRef','carrier','mode'].some(key=>!job[key]||job[key]!==probe[key]||job[key]!==account.journeyLine[key]))return null;
  const owner=await collection('barbers').findOne({_id:id},opts);
  return {op,probe,choice,transfer:[job.transferStatus,line.transferStatus,account.transferStatus,owner?.porting?.status].every(neutral)?'NONE':'REVIEW'};
 }
 async function closeClaim(key){
  await mongo.withSession(session=>session.withTransaction(async()=>{
   const job=await collection(jobs).findOne({_id:key,publicClaimClosedAt:{$exists:false}},{session});
   if(!job)return;
   const deletion=await collection('accountdeletions').findOne({accountId:job.businessId,status:'COMPLETED',product:'individual'},{session});
   if(!deletion)return;
   const facts=await evidence(job,session);if(!facts?.choice.selected)return;
   const changed=await collection('journeynumberchoices').updateOne({_id:job.businessId,'selected.optionId':facts.op.optionId,
    'selected.publicNumber':job.publicNumber,forwardingInventoryKey:job.phoneNumber,closedForwardingSelection:{$exists:false}},
    {$rename:{selected:'closedForwardingSelection'}},{session});
   if(changed.modifiedCount!==1)throw Error('SELECTION_CHANGED');
   await collection(jobs).updateOne({_id:key},{$set:{publicClaimClosedAt:now(),restorationOperation:facts.probe._id,deletionOperation:deletion._id}},{session});
  }));
 }
 async function inspect(job){
  const facts=await evidence(job);if(!facts)return {};
  const identity={businessId:job.businessId,providerSid:job.providerSid,phoneNumber:job.phoneNumber,operationId:job._id};
  let line;
  try{line=await client.incomingPhoneNumbers(job.providerSid).fetch();}
  catch(error){
   if(error.status!==404||error.code!==20404)throw error;
   const account=await client.api.accounts(accountSid).fetch();
   if(account.sid!==accountSid||account.status!=='active')throw Error('ACCOUNT_UNVERIFIED');
   const current=await client.incomingPhoneNumbers.list({phoneNumber:job.phoneNumber,limit:2});
   if(current.some(l=>l.sid===job.providerSid||l.accountSid!==accountSid))throw Error('CONFLICTING_READBACK');
   return {...identity,released:true};
  }
  return {...identity,owned:line.sid===job.providerSid&&line.phoneNumber===job.phoneNumber&&line.accountSid===accountSid&&
   line.friendlyName===facts.op.marker&&line.status==='in-use'&&line.voiceUrl===incoming&&line.voiceMethod==='POST',
   transfer:facts.transfer,directRingingVerified:true,publicNumber:job.publicNumber,simRef:job.simRef,carrier:job.carrier,mode:job.mode};
 }
 const provider={inspect,async releaseIfStillEligible(job){
  const current=await collection(jobs).findOne({_id:job._id,status:{$in:['SCHEDULED','RELEASE_PENDING']},
   assignmentId:job.assignmentId,businessId:job.businessId,providerSid:job.providerSid});
  if(!current||current.releaseAt>now())throw Error('HOLD_ACTIVE');
  const read=await inspect(current);
  if(read.released)return;
  if(!read.owned||read.transfer!=='NONE'||!read.directRingingVerified)throw Error('RELEASE_GUARD');
  await client.incomingPhoneNumbers(current.providerSid).remove();
 }};
 async function tick(){
  let healthy=true;
  for await(const job of collection(jobs).find({strategy:'forward_existing',phoneNumber:{$nin:protectedNumbers},
   $or:[{publicClaimClosedAt:{$exists:false}},{status:{$in:['SCHEDULED','RELEASE_PENDING']},releaseAt:{$lte:now()}}]})){
   try{
    if(!job.publicClaimClosedAt)await closeClaim(job._id);
    if(job.releaseAt<=now()&&job.status!=='RELEASED')await reconcileJourneyRelease(db,job._id,provider,now());
   }catch{healthy=false;console.error('C6_FORWARDING_CLOSEOUT_RETRY');}
  }
  recordSweep('release',healthy);
 }
 return {tick,inspect,closeClaim};
}
export function startForwardingCloseout(config){
 if(config.db.databaseName!=='glo_device_journey_c6')throw Error('INVALID_RELEASE_SCOPE');
 const worker=forwardingCloseout(config);let inflight;
 function run(){
   if(!inflight)inflight=worker.tick().catch(()=>{recordSweep('release',false);console.error('C6_CLOSEOUT_SWEEP_RETRY');}).finally(()=>{inflight=null;});
   return inflight;
 }
 void run();const timer=setInterval(run,30000);timer.unref();
 return async()=>{clearInterval(timer);await inflight;};
}
