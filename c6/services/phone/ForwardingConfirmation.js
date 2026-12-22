import {createHash,randomUUID} from 'node:crypto';

export const FORWARDING_CONFIRMATION_PATH='/api/phone/forwarding/confirmation';
export const isLiveForwardingOptionalCheckAvailable=(env={})=>env.GLO_FORWARDING_OPTIONAL_CHECK_ENABLED==='true'&&env.TWILIO_HTTP_AUTH_MODE==='enforce'&&!!env.TWILIO_AUTH_TOKEN&&Buffer.byteLength(String(env.FORWARDING_VERIFICATION_HMAC_SECRET||'').trim())>=32;
export const isForwardingOptionalCheckAvailable=(env={})=>env.GLO_SYNTHETIC_FORWARDING_OPTIONAL_CHECK==='true'||isLiveForwardingOptionalCheckAvailable(env);
const e164=/^\+[1-9]\d{7,14}$/;
const digest=values=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
const millis=value=>value==null?null:+new Date(value);
const strategy=b=>b?.numberStrategy||b?.phoneNumberStrategy||null;
export const hasConflictingPhoneStrategy=b=>!!(b?.numberStrategy&&b?.phoneNumberStrategy&&b.numberStrategy!==b.phoneNumberStrategy);

// Every supported source/strategy change invalidates the old attestation, even
// when the owner later switches back to exactly the previous values.
export const ownerForwardingInvalidation=()=>({forwardingOwnerConfirmation:null,forwardingConfigurationVersion:randomUUID()});
export const forwardingBindingInvalidation=()=>({...ownerForwardingInvalidation(),forwardingVerifiedAt:null,verificationSessionId:null,verificationWindowExpiresAt:null,verificationCodeDigest:null,verificationCallSid:null,verificationCodeAttempts:0,forwardingStatus:'not_started'});

export function forwardingFacts(b,assignment,{now=new Date()}={}){
 const selected=strategy(b)==='forward_existing'&&!hasConflictingPhoneStrategy(b);
 const source=b?.forwardFromNumber,dest=b?.forwardToNumber;
 const consistent=!!(selected&&assignment?._id&&String(assignment.barberId)===String(b?._id)&&assignment.role==='inbound_routing'&&assignment.status==='assigned'&&e164.test(dest||'')&&assignment.phoneNumber===dest&&assignment.numberKey===dest&&b.inboundRoutingNumber===dest&&assignment.providerSid&&assignment.providerSid===b.inboundRoutingSid&&!b.pendingInboundRoutingNumber);
 const configured=consistent&&e164.test(source||'')&&source!==dest;
 const revision=configured?digest([String(b._id),'forward_existing',source,dest,String(assignment._id),assignment.providerSid,millis(assignment.assignedAt),millis(assignment.updatedAt),b.forwardingConfigurationVersion||null]):null;
 const current=configured&&b.forwardingOwnerConfirmation?.revision===revision&&Number.isFinite(millis(b.forwardingOwnerConfirmation?.confirmedAt))&&!!b.forwardingOwnerConfirmation.confirmedAt;
 const expires=millis(b?.verificationWindowExpiresAt),expired=expires!==null&&expires<=+now;
 // Preserve prior independently verified legacy truth where there is no
 // assignment yet; activation still requires the canonical assignment.
 const independentlyVerified=!!(selected&&b.forwardingStatus==='verified'&&!expired&&(assignment?consistent:true));
 const assignedLegacy=!!(!assignment&&(b?.inboundRoutingNumber||dest||b?.twilioNumber||b?.assignedTwilioNumber));
 const setupRequirementSatisfied=!!(selected&&(current||independentlyVerified&&(consistent||assignedLegacy)));
 return {configured,revision,ownerConfirmed:!!current,ownerConfirmedAt:current?b.forwardingOwnerConfirmation.confirmedAt:null,independentlyVerified,independentlyVerifiedAt:independentlyVerified?b.forwardingVerifiedAt||null:null,
  setupState:independentlyVerified?'INDEPENDENTLY_VERIFIED':current?'OWNER_CONFIRMED':configured?'CONFIGURED':'NOT_CONFIGURED',setupRequirementSatisfied,
  optionalCheckState:!selected?'NOT_APPLICABLE':independentlyVerified?'VERIFIED':b.forwardingStatus==='verification_pending'?(expired?'EXPIRED':'PENDING'):b.forwardingStatus==='activation_failed'?'FAILED':'NOT_STARTED'};
}

export const forwardingConfirmationError=(code,status=409)=>Object.assign(Error(code),{code,status});

export async function confirmOwnerForwarding({Barber,Assignment,accountId,businessId,expectedRevision,authorizeShop,now=()=>new Date()}){
 if(!accountId)throw forwardingConfirmationError('UNAUTHORIZED',401);
 if(typeof businessId!=='string'||!/^[a-f0-9]{24}$/.test(businessId)||typeof expectedRevision!=='string'||!/^[a-f0-9]{64}$/.test(expectedRevision))throw forwardingConfirmationError('INVALID_FORWARDING_CONFIRMATION',400);
 if(String(accountId)!==businessId)throw forwardingConfirmationError('FORWARDING_BUSINESS_FORBIDDEN',403);
 return Barber.db.transaction(async session=>{
  const b=await Barber.findById(businessId).session(session).lean();
  if(!b||b.accountDeletedAt)throw forwardingConfirmationError('ACCOUNT_NOT_FOUND',404);
  if(b.staffOnlyAccount||!['individual','shop'].includes(b.productType))throw forwardingConfirmationError('OWNER_ACCOUNT_REQUIRED',403);
  if(b.productType==='shop')await authorizeShop(businessId,session);
  if(strategy(b)!=='forward_existing'||hasConflictingPhoneStrategy(b))throw forwardingConfirmationError('FORWARDING_STRATEGY_REQUIRED');
  const assignment=await Assignment.findOne({barberId:b._id,role:'inbound_routing'}).session(session).lean(),f=forwardingFacts(b,assignment,{now:now()});
  if(!f.configured)throw forwardingConfirmationError('FORWARDING_CONFIGURATION_REQUIRED');
  if(f.revision!==expectedRevision)throw forwardingConfirmationError('FORWARDING_REVISION_CONFLICT');
  if(f.ownerConfirmed)return {...f,replayed:true};
  // Force assignment-level conflict detection with concurrent reassignment.
  // Native write leaves updatedAt (part of the revision) unchanged.
  const fence=await Assignment.collection.updateOne({_id:assignment._id,status:'assigned'},{$inc:{forwardingConfirmationFence:1}},{session});
  if(fence.matchedCount!==1)throw forwardingConfirmationError('FORWARDING_REVISION_CONFLICT');
  const attestation={revision:f.revision,confirmedAt:now()};
  const result=await Barber.updateOne({_id:b._id},{$set:{forwardingOwnerConfirmation:attestation}},{session});
  if(result.matchedCount!==1)throw forwardingConfirmationError('FORWARDING_REVISION_CONFLICT');
  return {...forwardingFacts({...b,forwardingOwnerConfirmation:attestation},assignment,{now:now()}),replayed:false};
 });
}
