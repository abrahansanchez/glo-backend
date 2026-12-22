import {Types} from 'mongoose';
import {commercialAccess,commercialError as fail,phoneOffboarding} from '../billing/CommercialPolicy.js';
import {forwardingFacts} from '../phone/ForwardingConfirmation.js';

const terminal=['canceled','cancelled','completed','no_show','CANCELED','CANCELLED','COMPLETED','NO_SHOW'];
export function openAppointmentFilter(businessId,at){
 return {barberId:new Types.ObjectId(businessId),status:{$nin:terminal},$or:[
  {startAt:{$gte:at}},{endAt:{$gt:at}},{startAt:null,date:{$gte:at}},
  // A nonterminal record without a usable date needs manual resolution.
  {startAt:null,endAt:null,date:null}
 ]};
}
export async function hasOpenAppointments(db,businessId,at,{session}={}){
 return Boolean(await db.collection('appointments').findOne(openAppointmentFilter(businessId,at),{projection:{_id:1},session}));
}
export async function reportPilotForwardingOff({repository,Barber,Assignment,businessId,expectedRevision,now=()=>new Date()}){
 if(typeof expectedRevision!=='string'||!/^[a-f0-9]{64}$/.test(expectedRevision))throw fail('INVALID_ARGUMENTS');
 return repository.transaction(async({accounts,session})=>{
  const owner=await Barber.findById(businessId).session(session).lean();
  if(!owner||owner.productType!=='individual'||owner.staffOnlyAccount||owner.accountDeletedAt)throw fail('OWNER_ACCOUNT_REQUIRED');
  const assignment=await Assignment.findOne({barberId:owner._id,role:'inbound_routing'}).session(session).lean();
  const revision=forwardingFacts(owner,assignment,{now:now()}).revision;
  if(!revision||revision!==expectedRevision)throw fail('FORWARDING_REVISION_CONFLICT');
  const a=await accounts.findOne({businessId,'offboarding.action':'DISABLE_CARRIER_FORWARDING'},{session});
  if(!a)throw fail('OFFBOARDING_NOT_AVAILABLE');
  if(a.offboarding.ownerConfirmed===true&&a.offboarding.ownerConfirmationRevision===revision)
   return {ownerConfirmed:true,carrierVerifiedDisabled:false,releaseAuthorized:false,replayed:true};
  const f=await Assignment.collection.updateOne({_id:assignment._id,status:'assigned'},{$inc:{forwardingExitFence:1}},{session});
  const b=await Barber.collection.updateOne({_id:owner._id},{$inc:{forwardingExitFence:1}},{session});
  if(f.matchedCount!==1||b.matchedCount!==1)throw fail('FORWARDING_REVISION_CONFLICT');
  const written=await accounts.updateOne({_id:a._id,'offboarding.action':'DISABLE_CARRIER_FORWARDING'},{$set:{
   'offboarding.ownerConfirmed':true,'offboarding.ownerConfirmedAt':now(),'offboarding.ownerConfirmationRevision':revision}},{session});
  if(written.matchedCount!==1)throw fail('OFFBOARDING_NOT_AVAILABLE');
  return {ownerConfirmed:true,carrierVerifiedDisabled:false,releaseAuthorized:false,replayed:false};
 });
}
export async function pilotExitReadiness({db,commercialDb=db,businessId,owner,billingWritesAvailable=false,
 forwardingReportWritesAvailable=billingWritesAvailable,deletionIntake=false,now=new Date()}){
 const obj=new Types.ObjectId(businessId);
 const [a,assignment,open,calendar,oldEffects,work,mapping]=await Promise.all([
  commercialDb.collection('billingcommercialaccounts').findOne({businessId}),
  db.collection('phonenumberassignments').findOne({barberId:obj,role:'inbound_routing'},
   {projection:{barberId:1,role:1,status:1,providerSid:1,phoneNumber:1,numberKey:1,assignedAt:1,updatedAt:1}}),
  hasOpenAppointments(db,businessId,now),
  db.collection('calendarconnections').findOne({accountId:businessId,businessId,$or:[{status:{$ne:'DISCONNECTED'}},{tokenEnvelope:{$exists:true}}]},
    {projection:{_id:1}}),
  db.collection('accountdeletionprovidereffects').findOne({accountId:businessId,businessId,connectionId:{$type:'string'},status:{$ne:'COMPLETE'}},{projection:{_id:1}}),
  db.collection('calendarworks').findOne({businessId,status:{$in:['PENDING','RUNNING','FAILED','UNKNOWN']}},{projection:{_id:1}}),
  db.collection('calendarmappings').findOne({businessId,status:{$in:['PENDING','FAILED','UNKNOWN','DIVERGED']}},{projection:{_id:1}})
 ]);
 const access=commercialAccess(a,now);
 const strategy=owner.numberStrategy&&owner.phoneNumberStrategy&&owner.numberStrategy!==owner.phoneNumberStrategy?null:
  owner.numberStrategy||owner.phoneNumberStrategy||a?.phoneStrategy||null;
 const confirmed=a?.cancellationState==='CONFIRMED'&&(a.cancelAtPeriodEnd||a.status==='ENDED');
 const serviceEnded=a?.status==='ENDED'&&a.serviceEndsAt&&+new Date(a.serviceEndsAt)<=+now;
 const retain=!!(assignment&&['assigned','retained'].includes(assignment.status)&&(assignment.phoneNumber||assignment.providerSid))||
  [owner.inboundRoutingNumber,owner.assignedTwilioNumber,owner.twilioNumber].some(Boolean);
 const handling=a?.offboarding||(serviceEnded?phoneOffboarding({strategy,serviceEnd:a.serviceEndsAt}):null);
 const forwardingReportRevision=forwardingFacts(owner,assignment,{now}).revision;
 const reportedOff=!!(forwardingReportRevision&&handling?.ownerConfirmed===true&&handling.ownerConfirmationRevision===forwardingReportRevision);
 const workNeedsReview=!!(work||mapping);
 const blockers=[
  ...(open?['FUTURE_OR_UNRESOLVED_APPOINTMENTS']:[]),
  ...(workNeedsReview?['CALENDAR_WORK_REVIEW_REQUIRED']:[]),
  ...(oldEffects?['GOOGLE_REVOCATION_RECONCILIATION_REQUIRED']:calendar?['GOOGLE_CREDENTIAL_REVIEW_REQUIRED']:[]),
  ...(a?.stripeSubscriptionId&&!serviceEnded?['BILLING_END_NOT_CONFIRMED']:[]),
  ...(retain?['RETAINED_NUMBER_FALLBACK_POLICY_REQUIRED']:[]),
  'DATA_RETENTION_POLICY_REQUIRED'
 ];
 return {contract:'independent-pilot-exit-v1',billing:{status:a?.status||null,accessReasonCode:access.reasonCode,
  cancellationState:a?.cancellationState||null,confirmedServiceEndAt:serviceEnded?a.serviceEndsAt||null:
   confirmed?a.cancellationEffectiveAt||a.providerPeriodEndsAt||a.serviceEndsAt||null:null,
  effectiveAccessEndsAt:confirmed&&a.cancellationEffectiveAt&&a.serviceEndsAt?
   new Date(Math.min(+new Date(a.cancellationEffectiveAt),+new Date(a.serviceEndsAt))):a?.serviceEndsAt||null,
  serviceEndConfirmed:!!serviceEnded,cancelIsDeletion:false},
  phone:{strategy,assignedNumberRetained:retain,releaseAuthorized:false,retentionReviewAt:handling?.retentionReviewAt||null,
   forwardingInstructionsAvailable:strategy==='forward_existing',phoneSetupPath:'/api/phone/setup',forwardingReportRevision,
   disableInstructions:strategy==='forward_existing'?{en:'Use your carrier’s disable-forwarding instructions for the original line. Confirm the result with your carrier. Canceling Glō does not change forwarding.',es:'Usa las instrucciones de tu operador para desactivar el desvío en la línea original. Confirma el resultado con tu operador. Cancelar Glō no cambia el desvío.'}:null,
   ownerReportedForwardingOff:reportedOff,carrierVerifiedDisabled:false,
   unavailableBehavior:'UNAVAILABLE_HANGUP'},
  appointments:{openOrUnresolved:open,automaticCancellation:false},google:{connectedOrCredentialsRetained:!!calendar,
   workNeedsReview,revocationUncertain:!!oldEffects,automaticRevocation:false},
  deletion:{available:false,mode:deletionIntake?'DISPOSABLE_REQUEST_INTAKE':'OPERATOR_REVIEW',reasons:blockers,automaticallyDeletes:false},
  actions:{canCancelRenewal:!!(billingWritesAvailable&&a?.stripeSubscriptionId&&a.status!=='ENDED'&&
   !['PENDING','CONFIRMED'].includes(a.cancellationState)),
   canReportForwardingDisabled:!!(forwardingReportWritesAvailable&&forwardingReportRevision&&
    a?.offboarding?.action==='DISABLE_CARRIER_FORWARDING'&&!reportedOff),
   canReadPhoneSetup:true,canRequestDeletion:deletionIntake,canReleaseNumber:false}};
}
