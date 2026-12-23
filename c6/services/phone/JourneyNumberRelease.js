import {isProviderDatabase} from '../hostedSignupScope.js';
import {protectedLines} from './protectedLines.js';
import {Types} from 'mongoose';
import {randomUUID} from 'node:crypto';
import {JOURNEY_OFFER_VERSION} from '../billing/CommercialPolicy.js';

const day = 86400000;
const validNumber = n => /^\+[1-9]\d{7,14}$/.test(n || '');

export async function bindJourneyLine(db,owner,session){
 const line=await db.collection('phonenumberassignments').findOne({barberId:owner._id,role:'inbound_routing',status:'assigned'}, {session});
 if(!line || line.provider!=='twilio' || !validNumber(line.phoneNumber) || line.phoneNumber!==line.numberKey ||
    owner.inboundRoutingNumber!==line.phoneNumber || owner.inboundRoutingSid!==line.providerSid || !/^PN[0-9a-f]{32}$/i.test(line.providerSid))
  throw Object.assign(Error('NUMBER_OWNERSHIP_UNVERIFIED'),{code:'NUMBER_OWNERSHIP_UNVERIFIED'});
 const borrowed=isProviderDatabase(db.databaseName) && line.phoneNumber===protectedLines().borrowedLine;
 return {...(borrowed?{borrowedTestLine:true}:{}),assignmentId:line._id,phoneNumber:line.phoneNumber,providerSid:line.providerSid};
}

// Called in the same transaction as the verified subscription end. The
// receipt survives deletion of the user. A duplicate delivery reuses it.
export async function scheduleJourneyRelease(db,account,session){
 if(account.terms?.version!==JOURNEY_OFFER_VERSION || account.status!=='ENDED' || !account.journeyLine)return null;
 const end=new Date(account.serviceEndsAt);
 if(!Number.isFinite(+end))throw Error('SERVICE_END_REQUIRED');
 if(account.journeyLine.borrowedTestLine===true || isProviderDatabase(db.databaseName) && account.journeyLine.phoneNumber===protectedLines().borrowedLine)return {serviceEnd:end,state:'BORROWED_TEST_LINE',releaseAt:null};
 const key=account.stripeSubscriptionId;
 const record={businessId:account.businessId,...account.journeyLine,serviceEnd:end,releaseAt:new Date(+end+6*day),
  strategy:account.phoneStrategy,status:'SCHEDULED'};
 const receipt=await db.collection('journeynumberreleases').findOneAndUpdate({_id:key,businessId:record.businessId,
  assignmentId:record.assignmentId,providerSid:record.providerSid},{$setOnInsert:record},{session,upsert:true,returnDocument:'after'});
 return {serviceEnd:receipt.serviceEnd,releaseAt:receipt.releaseAt,operationId:key,state:receipt.status,number:receipt.phoneNumber};
}

// The transport must enforce the same owner/assignment/transfer/forwarding
// preconditions at dispatch and deduplicate the operation key. No live
// transport is installed until those capabilities have been verified.
export async function reconcileJourneyRelease(db,key,provider,now=new Date()){
 const jobs=db.collection('journeynumberreleases'),job=await jobs.findOne({_id:key});
 if(!job || job.status==='RELEASED' || job.releaseAt>now)return job;
 if(isProviderDatabase(db.databaseName) && job.phoneNumber===protectedLines().borrowedLine)return job;
 const filter={_id:key,businessId:job.businessId,assignmentId:job.assignmentId,providerSid:job.providerSid,status:{$ne:'RELEASED'}};
 const lease=randomUUID();
 const acquired=await jobs.findOneAndUpdate({...filter,$or:[{leaseUntil:{$exists:false}},{leaseUntil:{$lte:now}}]},
  {$set:{lease,leaseUntil:new Date(+now+60000)}},{returnDocument:'after'});
 if(!acquired)return jobs.findOne({_id:key});
 const update=(status,reason)=>jobs.findOneAndUpdate({...filter,lease},{$set:{status,reason,checkedAt:now},$unset:{lease:'',leaseUntil:''}},{returnDocument:'after'});
 const line=await db.collection('phonenumberassignments').findOne({_id:job.assignmentId,barberId:new Types.ObjectId(job.businessId),
  role:'inbound_routing',phoneNumber:job.phoneNumber,numberKey:job.phoneNumber,providerSid:job.providerSid,status:{$in:['assigned','retained']}});
 if(!line)return update('RELEASE_PENDING','OWNERSHIP_REVIEW');
 try{
  const observed=await provider.inspect(job);
  if(observed.operationId===key && observed.released===true && observed.providerSid===job.providerSid &&
     observed.phoneNumber===job.phoneNumber && observed.businessId===job.businessId)return update('RELEASED','PROVIDER_CONFIRMED');
  if(observed.businessId!==job.businessId || observed.phoneNumber!==job.phoneNumber || observed.providerSid!==job.providerSid ||
     observed.owned!==true || observed.transfer!=='NONE' || !['new_number','forward_existing'].includes(job.strategy) ||
     job.strategy==='forward_existing' && (observed.directRingingVerified!==true || job.publicNumber &&
      (observed.publicNumber!==job.publicNumber || observed.simRef!==job.simRef || observed.carrier!==job.carrier || observed.mode!==job.mode)))
   return update('RELEASE_PENDING','TRANSFER_ROUTING_OR_OWNERSHIP_REVIEW');
  await provider.releaseIfStillEligible(job);
  return update('RELEASE_PENDING','AWAITING_PROVIDER_READBACK');
 }catch{return update('RELEASE_PENDING','PROVIDER_RECONCILIATION_REQUIRED');}
}
