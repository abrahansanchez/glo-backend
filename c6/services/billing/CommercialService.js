import {forwardingFacts} from '../phone/ForwardingConfirmation.js';
import {supportedForwarding} from '../phone/JourneyForwarding.js';
import {bindJourneyLine,scheduleJourneyRelease} from '../phone/JourneyNumberRelease.js';
import {Types} from 'mongoose';
import {createHash,randomUUID} from 'node:crypto';
import {sharedLaunchSnapshot} from './PilotEnrollment.js';
import {commercialOffer,commercialError as fail,newOfferVersion,JOURNEY_OFFER_VERSION,phoneOffboarding,billingEntitled,commercialAccess,isCommercialOfferVersion} from './CommercialPolicy.js';
const retrievedProof=Symbol('trustedStripeRetrieve');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const introTier=a=>['RESERVED','PROMISED','CONSUMED'].includes(a.launchState)?'INTRODUCTORY':'STANDARD';
const operational=(p,version)=>p.businessComplete&&p.assignedAuthorized&&['new_number','forward_existing'].includes(p.strategy)&&(p.strategy!=='forward_existing'||version===JOURNEY_OFFER_VERSION||(p.forwardingSetupReady??p.forwardingVerified));
export class CommercialService{
 constructor({offerEnvironment={},repository,authorize,identity,phoneState,payment,command,stopCalls,admit,now=()=>new Date(),pilotStopTracking=false,sharedLaunchLedgerId,enabled=false,salesEnabled=false,reservationSweepOwnBusiness=false}){Object.assign(this,{offerEnvironment,repository,authorize,identity,phoneState,payment,command,stopCalls,admit,now,pilotStopTracking,sharedLaunchLedgerId,enabled,salesEnabled,reservationSweepOwnBusiness});}
 async owner(accountId,admission=true){if(!this.enabled)throw fail('COMMERCIAL_DISABLED');const b=await this.authorize(accountId);if(!b||b.staffOnlyAccount||String(b._id)!==String(accountId)||!['individual','shop'].includes(b.productType))throw fail('OWNER_ACCOUNT_REQUIRED');if(admission)await this.admit?.(b);return b;}
 async boundAccount(b){const a=await this.repository.require(String(b._id));if(a.product!==b.productType)throw fail('PRODUCT_CHANGE_REVIEW_REQUIRED');return a;}
 sales(){if(!this.salesEnabled)throw fail('COMMERCIAL_SALES_DISABLED');}
 async verifyPendingIdentity(b,a,{session,fence=false}={}){
  if(!this.sharedLaunchLedgerId)return;
  const identity=await this.identity(b,{session,fence});
  if(!identity)throw fail('VERIFIED_BUSINESS_IDENTITY_REQUIRED');
  if(identity!==a._id)throw fail('BUSINESS_IDENTITY_ALREADY_BOUND');
 }
 async enrollmentState(accountId,{blockedReason=null}={}){
  const blocked=reasonCode=>({reasonCode,quotedLaunchTier:null,acceptedLaunchState:null,reservationExpiresAt:null,
   actions:{canAccept:false,canSavePaymentMethod:false,canActivate:false}});
  const owner=await this.owner(accountId,false);
  if(!this.salesEnabled||!this.sharedLaunchLedgerId)return blocked(blockedReason||'COMMERCIAL_SALES_DISABLED');
  try{
   await this.admit?.(owner);
   const result=await this.repository.transaction(async({session,accounts,capacity})=>{
    const identity=await this.identity(owner,{session});
    if(!identity)throw fail('VERIFIED_BUSINESS_IDENTITY_REQUIRED');
    const own=await accounts.findOne({businessId:accountId},{session}),same=await accounts.findOne({_id:identity},{session});
    if(same&&same.businessId!==accountId||own&&own._id!==identity)throw fail('BUSINESS_IDENTITY_ALREADY_BOUND');
    if(!own&&owner.stripeSubscriptionId)throw fail('EXISTING_SUBSCRIPTION_REVIEW_REQUIRED');
    if(own&&(!['PREACTIVATION','PREACTIVATION_PAUSED','PAYMENT_METHOD_VERIFIED','PREACTIVATION_EXPIRED'].includes(own.status)||own.trialUsed))
     throw fail('EXISTING_SUBSCRIPTION_REVIEW_REQUIRED');
    if(own&&!isCommercialOfferVersion(own.terms.version))throw fail('OFFER_COMPATIBILITY_REQUIRED');
    const launch=await sharedLaunchSnapshot({capacity,accounts,session,ledgerId:this.sharedLaunchLedgerId});
    const refresh=own?.status==='PREACTIVATION_EXPIRED'||own?.launchState==='RESERVED'&&+own.reservationExpiresAt<=+this.now();
    const tier=own&&!refresh?introTier(own):launch.held+launch.consumed-(refresh&&own.launchState==='RESERVED'?1:0)<100?'INTRODUCTORY':'STANDARD';
    return {own,refresh,tier};
   });
   let activate=false;
   if(result.own&&!result.refresh&&result.own.status==='PAYMENT_METHOD_VERIFIED'&&!result.own.stopped&&+result.own.phoneAuthorityExpiresAt>+this.now()){
    const p=await this.phoneState(owner);
    activate=operational(p,result.own.terms.version);
   }
   return {offerVersion:result.own?.terms.version||newOfferVersion(owner.productType,this.offerEnvironment),reasonCode:null,quotedLaunchTier:result.tier,acceptedLaunchState:result.own?.launchState||null,
    reservationExpiresAt:result.refresh?null:result.own?.reservationExpiresAt||null,
    actions:{canAccept:!result.own||result.refresh,canSavePaymentMethod:!!result.own&&!result.refresh&&this.public(result.own).actions.canSavePaymentMethod,canActivate:activate}};
  }catch(e){return blocked(['BUSINESS_IDENTITY_ALREADY_BOUND','VERIFIED_BUSINESS_IDENTITY_REQUIRED','CANARY_NOT_ADMITTED',
   'EXISTING_SUBSCRIPTION_REVIEW_REQUIRED','OFFER_COMPATIBILITY_REQUIRED','LAUNCH_CAPACITY_RECONCILIATION_REQUIRED'].includes(e?.code)?e.code:'BILLING_OPERATION_FAILED');}
 }
 async checkoutEligibility(owner,session){
  const claim=await this.checkoutClaim?.(String(owner._id),session);
  if(!claim||claim.reasonCode)return claim;
  try{this.sales();await this.admit?.(owner);}
  catch(error){return {reasonCode:error.code||'COMMERCIAL_SALES_DISABLED'};}
  return claim;
 }
 async assertCheckoutClaim(owner,session){
  const claim=await this.checkoutEligibility(owner,session);
  if(claim?.reasonCode)throw fail(claim.reasonCode);
 }
 async accept(accountId,input){
  this.sales();const b=await this.owner(accountId),shared=this.sharedLaunchLedgerId;
  if(!input||Object.keys(input).sort().join(',')!==(shared?'accepted,expectedLaunchTier,offerVersion':'accepted,offerVersion')||
     input.accepted!==true||!isCommercialOfferVersion(input.offerVersion)||shared&&!['INTRODUCTORY','STANDARD'].includes(input.expectedLaunchTier))
   throw fail('ACCEPTED_TERMS_REQUIRED');
  return this.repository.transaction(async({session,accounts,capacity})=>{
   if(input.offerVersion===JOURNEY_OFFER_VERSION && this.checkoutClaim)await this.assertCheckoutClaim(b,session);
   const now=this.now(),identity=await this.identity(b,{session,fence:!!shared});
   if(typeof identity!=='string'||!/^[a-f0-9]{64}$/.test(identity))throw fail('VERIFIED_BUSINESS_IDENTITY_REQUIRED');
   if(shared){
    await sharedLaunchSnapshot({capacity,accounts,session,ledgerId:shared});
    const current=await accounts.findOne({businessId:String(b._id)},{session});
    if(current&&current._id!==identity)throw fail('BUSINESS_IDENTITY_ALREADY_BOUND');
   }
   const expired=await accounts.find({launchState:'RESERVED',reservationExpiresAt:{$lte:now},...(this.reservationSweepOwnBusiness?{businessId:String(b._id)}:{})},{session}).limit(100).toArray();
   for(const row of expired){
    const released=await capacity.updateOne({_id:'first100',held:{$gt:0}},{$inc:{held:-1}},{session});
    if(released.matchedCount!==1)throw fail('LAUNCH_CAPACITY_RECONCILIATION_REQUIRED');
    await accounts.updateOne({_id:row._id,launchState:'RESERVED'},{$set:{launchState:'EXPIRED',status:'PREACTIVATION_EXPIRED'}},{session});
   }
   const tierCheck=tier=>{if(shared&&input.expectedLaunchTier!==tier)throw fail('OFFER_AVAILABILITY_CHANGED');};
   const reserve=async()=>{
    const slot=await capacity.findOneAndUpdate({_id:'first100',...(shared?{authorityId:shared}:{}),$expr:{$lt:[{$add:['$held','$consumed']},100]}},{$inc:{held:1}},{session,returnDocument:'after'});
    tierCheck(slot?'INTRODUCTORY':'STANDARD');
    return slot;
   };
   const old=await accounts.findOne({_id:identity},{session});
   if(old){
    if(old.businessId!==String(b._id))throw fail('BUSINESS_IDENTITY_ALREADY_BOUND');
    if(old.product!==b.productType)throw fail('PRODUCT_CHANGE_REVIEW_REQUIRED');
    if(old.terms.version!==input.offerVersion)throw fail('OFFER_COMPATIBILITY_REQUIRED');
    if(old.status==='PREACTIVATION_EXPIRED'&&!old.trialUsed){
     const slot=await reserve();
     old.status='PREACTIVATION';old.launchState=slot?'RESERVED':'STANDARD';old.reservationExpiresAt=slot?new Date(+now+30*60000):null;
     await accounts.replaceOne({_id:old._id},old,{session});
    }else tierCheck(introTier(old));
    return this.public(old);
   }
   if(input.offerVersion!==newOfferVersion(b.productType,this.offerEnvironment))throw fail('ACCEPTED_TERMS_REQUIRED');
   if(input.offerVersion===JOURNEY_OFFER_VERSION){
    const choice=await this.repository.appDb.collection('journeynumberchoices').findOne({_id:String(b._id)},{session});
    if(!choice?.selected?.optionId)throw fail('NUMBER_SELECTION_REQUIRED');
    if(choice.selected.strategy==='forward_existing'){
     if(!this.forwardingProvidersAvailable?.())throw fail('LINE_VERIFICATION_UNAVAILABLE');
     if(!supportedForwarding(choice.selected,this.now()))throw fail('FORWARDING_SUPPORT_EXPIRED');
    }
   }
   if(b.stripeSubscriptionId)throw fail('EXISTING_SUBSCRIPTION_REVIEW_REQUIRED');
   if(!shared){
    if(!await capacity.findOne({_id:'first100'},{session})&&await accounts.countDocuments({launchState:{$in:['RESERVED','PROMISED','CONSUMED']}},{session}))
     throw fail('LAUNCH_CAPACITY_RECONCILIATION_REQUIRED');
    await capacity.updateOne({_id:'first100'},{$setOnInsert:{held:0,consumed:0}},{session,upsert:true});
   }
   const cap=await reserve();
   const a={_id:identity,activationBinding:randomUUID(),businessId:String(b._id),product:b.productType,terms:commercialOffer(b.productType,{version:input.offerVersion}),
    acceptedAt:now,termsHash:hash(commercialOffer(b.productType,{version:input.offerVersion})),launchState:cap?'RESERVED':'STANDARD',
    reservationExpiresAt:cap?new Date(+now+30*60000):null,status:'PREACTIVATION',phoneAuthorityExpiresAt:null,trialUsed:false,
    packs:[],includedRemaining:0,reserved:0,debt:0,stopped:false,createdAt:now};
   await accounts.insertOne(a,{session});return this.public(a);
  });
 }
 public(a){const access=commercialAccess(a,this.now());return {serverNow:this.now(),accessReasonCode:access.reasonCode,recoveryReasonCode:a.status==='RECOVERY'?'PAYMENT_FAILED':null,offerHistory:a.offerHistory||[],trialCompatibility:a.trialCompatibility||null,businessId:a.businessId,offerVersion:a.terms.version,terms:a.terms,acceptedAt:a.acceptedAt,acceptedTermsHash:a.termsHash,paidCycles:a.paidCycles||0,introductoryCyclesRemaining:['PROMISED','CONSUMED','RESERVED'].includes(a.launchState)?Math.max(0,3-(a.paidCycles||0)):0,launchState:a.launchState,reservationExpiresAt:a.reservationExpiresAt,status:a.status,trialStartedAt:a.trialStartedAt||null,trialEndsAt:a.trialEndsAt||null,periodStartsAt:a.paidPeriodStart?new Date(a.paidPeriodStart*1000):a.providerPeriodStartsAt||null,nextBillingAt:a.cancelAtPeriodEnd?null:a.status==='TRIALING'?a.trialEndsAt||null:a.status==='ACTIVE'?a.providerPeriodEndsAt||a.serviceEndsAt||null:null,serviceEndsAt:a.serviceEndsAt||null,cancelAtPeriodEnd:!!a.cancelAtPeriodEnd,cancellationState:a.cancellationState||null,commercialReady:billingEntitled(a,this.now()),actions:{canSavePaymentMethod:this.salesEnabled&&['PREACTIVATION','PREACTIVATION_PAUSED','PAYMENT_METHOD_VERIFIED'].includes(a.status)||!!a.stripeSubscriptionId&&['TRIALING','ACTIVE','RECOVERY'].includes(a.status),canCancel:!['PENDING','CONFIRMED'].includes(a.cancellationState)&&a.status!=='ENDED'&&(!!a.stripeSubscriptionId||['PREACTIVATION','PREACTIVATION_PAUSED','PAYMENT_METHOD_VERIFIED'].includes(a.status)),canStopAI:!a.stopped&&['ACTIVATION_PENDING','TRIALING','ACTIVE','RECOVERY'].includes(a.status),canBuyPack:this.salesEnabled&&a.status==='ACTIVE'&&billingEntitled(a,this.now())&&!a.debt},aiAnsweringEligible:this.usable(a)&&a.includedRemaining+(a.status==='ACTIVE'?(a.packs||[]).filter(p=>!p.revoked&&+new Date(p.expiresAt)>+this.now()).reduce((n,p)=>n+p.remaining,0):0)>=(this.maxCallSeconds||1),usage:{includedSeconds:a.includedRemaining,reservedSeconds:a.reserved,purchasedSeconds:(a.packs||[]).filter(p=>+new Date(p.expiresAt)>+this.now()).reduce((n,p)=>n+p.remaining,0),debtSeconds:a.debt,nextResetAt:a.serviceEndsAt||null,period:(a.paidCycles||0)>0?'PAID':'TRIAL',packs:(a.packs||[]).map(p=>({reference:hash(p.id).slice(0,24),remainingSeconds:p.remaining,expiresAt:p.expiresAt,revoked:!!p.revoked}))},nextAction:['PREACTIVATION','PREACTIVATION_PAUSED'].includes(a.status)?'SAVE_PAYMENT_METHOD':a.status==='PAYMENT_METHOD_VERIFIED'?'COMPLETE_PHONE_SETUP':a.status==='ACTIVATION_PENDING'?'WAIT_FOR_SERVER_CONFIRMATION':billingEntitled(a,this.now())?'REFRESH_ONBOARDING':'REVIEW_BILLING'};}
 usable(a){return billingEntitled(a,this.now())&&!a.stopped&&!a.debt;}
 async setup(accountId,key){
  const b=await this.owner(accountId,false);
  const a=await this.boundAccount(b).catch(async error=>{
   if(error.code==='ACCEPTED_OFFER_REQUIRED' && this.checkoutClaim)await this.assertCheckoutClaim(b);
   throw error;
  });
  const maintenance=Boolean(a.stripeSubscriptionId)&&['TRIALING','ACTIVE','RECOVERY'].includes(a.status);
  const journey=!maintenance&&a.terms.version===JOURNEY_OFFER_VERSION;
  if(!maintenance){
   this.sales();
   await this.admit?.(b);
   await this.verifyPendingIdentity(b,a);
   if(journey){
    const choice=await this.repository.appDb.collection('journeynumberchoices').findOne({_id:String(b._id)});
    if(!choice?.selected?.optionId)throw fail('NUMBER_SELECTION_REQUIRED');
    if(choice.selected.strategy==='forward_existing'){
     if(!this.forwardingProvidersAvailable?.())throw fail('LINE_VERIFICATION_UNAVAILABLE');
     if(!supportedForwarding(choice.selected,this.now()))throw fail('FORWARDING_SUPPORT_EXPIRED');
    }
   }
   if(journey && this.checkoutClaim)await this.assertCheckoutClaim(b);
   if(journey&&!['PREACTIVATION','PREACTIVATION_PAUSED'].includes(a.status))throw fail('PREACTIVATION_NOT_AVAILABLE');
  }
  // The account's activation binding survives a lost response or a new device session.
  const operationKey=journey?'setup_'+a.activationBinding:key;
  return this.command(b,operationKey,'commercial.setup',{offerVersion:a.terms.version},async()=>{
   if(!maintenance)await this.verifyPendingIdentity(b,a);
   const result=await this.payment.setup(b,a,operationKey);
   if(result.customerId)await this.repository.db.collection('billingcommercialaccounts').updateOne({_id:a._id},{$set:{
    pendingStripeCustomer:result.customerId,...(journey?{journeySetupIntentId:result.setupIntentId}:{})
   }});
   return result;
  });
 }

 async confirmPayment(accountId,input){const b=await this.owner(accountId,false),existing=await this.boundAccount(b),maintenance=!!existing.stripeSubscriptionId&&['TRIALING','ACTIVE','RECOVERY'].includes(existing.status);if(!maintenance){this.sales();await this.admit?.(b);await this.verifyPendingIdentity(b,existing);}const proof=await this.payment.verify(b,input);if(!proof?.customer||!proof.paymentMethod)throw fail('PAYMENT_METHOD_REQUIRED');if(existing.pendingStripeCustomer&&proof.customer!==existing.pendingStripeCustomer)throw fail('PAYMENT_METHOD_REQUIRED');
 if(maintenance){if(proof.customer!==existing.stripeCustomerId)throw fail('PAYMENT_METHOD_REQUIRED');return this.command(b,'default_'+hash(proof.setupIntentId),'commercial.paymentMethodUpdate',{subscriptionId:existing.stripeSubscriptionId,setupIntentId:proof.setupIntentId},async()=>{await this.payment.updateDefault(b,existing,proof);await this.repository.db.collection('billingcommercialaccounts').updateOne({_id:existing._id},{$set:{payment:proof}});return {status:'PAYMENT_METHOD_UPDATED',readinessUnchanged:true,nextAction:'WAIT_FOR_SERVER_CONFIRMATION'};});}
 return this.repository.transaction(async({accounts,capacity,session})=>{const a=await accounts.findOne({businessId:String(b._id)},{session});if(!a||a.trialUsed||!['PREACTIVATION','PAYMENT_METHOD_VERIFIED','PREACTIVATION_PAUSED'].includes(a.status))throw fail('PREACTIVATION_NOT_AVAILABLE');
 await this.verifyPendingIdentity(b,a,{session,fence:true});
 if(a.launchState==='RESERVED'&&+a.reservationExpiresAt<=+this.now())throw fail('OFFER_RESERVATION_EXPIRED');a.payment=proof;a.status='PAYMENT_METHOD_VERIFIED';a.phoneAuthorityExpiresAt=new Date(+this.now()+24*3600000);if(a.launchState==='RESERVED')a.launchState='PROMISED';await accounts.replaceOne({_id:a._id},a,{session});return this.public(a);});}
 async provisioningAuthority(businessId){const a=await this.repository.account(String(businessId));if(!a)return {authorized:false};try{await this.owner(String(businessId));}catch(e){if(e.code==='CANARY_NOT_ADMITTED'||e.reasonCode==='CANARY_NOT_ADMITTED')return {authorized:false,reasonCode:'CANARY_NOT_ADMITTED'};throw e;}return {authorized:this.salesEnabled&&a.status==='PAYMENT_METHOD_VERIFIED'&&+new Date(a.phoneAuthorityExpiresAt)>+this.now(),expiresAt:a.phoneAuthorityExpiresAt,businessId:a.businessId,maxNumbers:1,aiAnswering:false};}
 async activate(accountId,key){this.sales();const b=await this.owner(accountId),a=await this.boundAccount(b);if(a.stopped)throw fail('COMMERCIAL_AI_STOPPED');if(a.status==='ACTIVATION_PENDING')throw fail('BILLING_RECONCILIATION_REQUIRED');if(a.trialUsed||a.status!=='PAYMENT_METHOD_VERIFIED'||+new Date(a.phoneAuthorityExpiresAt)<=+this.now())throw fail('PREACTIVATION_EXPIRED');
 await this.verifyPendingIdentity(b,a);
 const phone=await this.phoneState(b);if(!operational(phone,a.terms.version))throw fail('PHONE_NOT_OPERATIONAL');
 return this.command(b,key,'commercial.activate',{termsHash:a.termsHash},async()=>{
 let dispatched=false;
 const result=await this.payment.activate(b,a,async(manifest={})=>{
 const current=await this.owner(accountId);await this.boundAccount(current);const latest=await this.phoneState(current);
 if(!operational(latest,a.terms.version))throw fail('PHONE_NOT_OPERATIONAL');
 const claimed=await this.repository.transaction(async({session,accounts})=>{
  const pending=await accounts.findOne({_id:a._id,status:'PAYMENT_METHOD_VERIFIED',trialUsed:false},{session});
  if(!pending||!pending.payment||pending.payment.customer!==a.payment?.customer||
    pending.payment.paymentMethod!==a.payment?.paymentMethod||pending.payment.setupIntentId!==a.payment?.setupIntentId)
   throw fail('BILLING_RECONCILIATION_REQUIRED');
  await this.verifyPendingIdentity(current,pending,{session,fence:true});
  const journeyLine=pending.terms.version===JOURNEY_OFFER_VERSION?await bindJourneyLine(this.repository.appDb,current,session):null;
  if(journeyLine && latest.strategy==='forward_existing'){
   const choice=await this.repository.appDb.collection('journeynumberchoices').findOne({_id:String(current._id)},{session});
   const selected=choice?.selected;
   if(!supportedForwarding(selected,this.now()))throw fail('FORWARDING_SUPPORT_EXPIRED');
   if(selected?.strategy!=='forward_existing'||selected.number!==journeyLine.phoneNumber||selected.publicNumber!==current.forwardFromNumber||
      selected.number!==current.forwardToNumber||selected.carrier!==current.forwardingCarrier)throw fail('FORWARDING_CONFIGURATION_CHANGED');
   Object.assign(journeyLine,{publicNumber:selected.publicNumber,carrier:selected.carrier,mode:selected.mode,simRef:selected.simRef});
  }
  return accounts.updateOne({_id:a._id,status:'PAYMENT_METHOD_VERIFIED',trialUsed:false,phoneAuthorityExpiresAt:{$gt:this.now()}},
   {$set:{...(journeyLine?{journeyLine}:{}),status:'ACTIVATION_PENDING',trialUsed:true,phoneStrategy:latest.strategy,stripeCustomerId:pending.payment.customer,priceIds:manifest.priceIds||null}},{session});
 });
 if(claimed.modifiedCount!==1)throw fail('BILLING_RECONCILIATION_REQUIRED');dispatched=true;
 });
 // A timeout after dispatch leaves pending: never restore eligibility or retry blindly.
 if(!dispatched)throw fail('PROVIDER_CONTRACT_INVALID');if(!/^sub_[A-Za-z0-9]+$/.test(result?.subscriptionId||''))throw fail('PROVIDER_RESPONSE_INVALID');
 await this.repository.db.collection('billingcommercialaccounts').updateOne({_id:a._id,status:'ACTIVATION_PENDING'},{$set:{stripeSubscriptionId:result.subscriptionId,stripeCustomerId:a.payment.customer,priceIds:result.priceIds||null,scheduleId:result.scheduleId||null,expectedTrialEnd:result.expectedTrialEnd||null,phoneStrategy:phone.strategy}});return {status:'ACTIVATION_PENDING',nextAction:'WAIT_FOR_SERVER_CONFIRMATION'};});}
 async cancel(accountId,key){
  const b=await this.owner(accountId,false),a=await this.boundAccount(b);
  if(!/^[A-Za-z0-9_-]{16,128}$/.test(key||''))throw fail('IDEMPOTENCY_KEY_REQUIRED');
  if(a.status==='ENDED')return {status:'ENDED',idempotentReplay:true};
  if(a.cancellationState==='CONFIRMED'&&a.cancelAtPeriodEnd)
   return {status:'CONFIRMED',confirmedServiceEndAt:a.cancellationEffectiveAt||a.providerPeriodEndsAt||a.serviceEndsAt,idempotentReplay:true};
  if(!a.stripeSubscriptionId){
   if(a.status==='ACTIVATION_PENDING')throw fail('BILLING_RECONCILIATION_REQUIRED');
   return this.repository.transaction(async({accounts,capacity,session})=>{
    const current=await accounts.findOne({_id:a._id},{session});
    if(current.stripeSubscriptionId||current.status==='ACTIVATION_PENDING')throw fail('BILLING_RECONCILIATION_REQUIRED');
    if(current.status==='ENDED')return {status:'ENDED',providerRequest:false,idempotentReplay:true};
    if(['RESERVED','PROMISED'].includes(current.launchState)){
     const released=await capacity.updateOne({_id:'first100',held:{$gt:0}},{$inc:{held:-1}},{session});
     if(released.matchedCount!==1)throw fail('LAUNCH_CAPACITY_RECONCILIATION_REQUIRED');
     current.launchState='ENDED_UNPAID';
    }
    current.status='ENDED';current.phoneStrategy=b.numberStrategy||b.phoneNumberStrategy||null;current.serviceEndsAt=this.now();
    await accounts.replaceOne({_id:a._id},current,{session});return {status:'ENDED',providerRequest:false};
   });
  }
  const digest=hash(key);
  if(a.cancellationState==='PENDING'&&a.cancellationCommandHash&&a.cancellationCommandHash!==digest)
   throw fail('BILLING_RECONCILIATION_REQUIRED');
  return this.command(b,key,'commercial.cancel',{subscription:a.stripeSubscriptionId},async()=>{
   const owned=await this.repository.db.collection('billingcommercialaccounts').updateOne({_id:a._id,
    stripeSubscriptionId:a.stripeSubscriptionId,status:{$ne:'ENDED'},cancellationState:{$nin:['PENDING','CONFIRMED']}},
    {$set:{cancellationState:'PENDING',cancellationCommandHash:digest,cancellationRequestedAt:this.now(),...(a.terms.version===JOURNEY_OFFER_VERSION?{exitReceiptId:randomUUID()}:{})}});
   if(owned.matchedCount!==1)throw fail('BILLING_RECONCILIATION_REQUIRED');
   await this.payment.cancel(a);return {status:'CONFIRMATION_PENDING',nextAction:'REFRESH_BILLING'};
  });
 }
 async exitReview(accountId){
  const owner=await this.owner(accountId,false),account=await this.boundAccount(owner);
  if(account.terms.version!==JOURNEY_OFFER_VERSION)throw fail('OFFER_COMPATIBILITY_REQUIRED');
  const current=this.public(account),line=account.journeyLine;
  const end=current.cancellationState==='CONFIRMED'?account.cancellationEffectiveAt:
   current.status==='TRIALING'?current.trialEndsAt:current.status==='ACTIVE'?account.providerPeriodEndsAt:null;
  const known=Boolean(end && new Date(end)>this.now() && !account.reconciliationRequired);
  const renewal=current.cancellationState||(['TRIALING','ACTIVE'].includes(current.status)&&account.stripeSubscriptionId?'ON':'UNCONFIRMED');
  return {status:current.status,renewal,offerVersion:account.terms.version,
   timeZone:owner.availability?.timezone||null,asOf:this.now(),canConfirm:known&&current.actions.canCancel,
   serviceEndIfConfirmed:known?end:null,trialFirstChargeAvoidedIfConfirmed:known&&current.status==='TRIALING'?true:null,
   number:line?{strategy:account.phoneStrategy,publicNumber:line.publicNumber||line.phoneNumber,
    gloNumber:line.phoneNumber,carrier:line.carrier||null,simRef:line.simRef||null,
    projectedHoldUntil:known&&!line.borrowedTestLine?new Date(+new Date(end)+6*86400000):null}:null};
 }
 async exitReceipt(accountId){
  const b=await this.owner(accountId,false),a=await this.boundAccount(b);
  if(!a.exitReceiptId)return {state:'NOT_REQUESTED'};
  const release=a.offboarding?.operationId?await this.repository.appDb.collection('journeynumberreleases').findOne({
   _id:a.stripeSubscriptionId,businessId:String(b._id),assignmentId:a.journeyLine?.assignmentId,providerSid:a.journeyLine?.providerSid
  }):null;
  let restoration=null,restorationEvidenceMode=null;
  if(a.phoneStrategy==='forward_existing'){
   restoration='UNVERIFIED';
   if(a.journeyLine){
    const db=this.repository.appDb;
    const [owner,line]=await Promise.all([
     db.collection('barbers').findOne({_id:b._id}),
     db.collection('phonenumberassignments').findOne({_id:a.journeyLine.assignmentId,barberId:b._id,providerSid:a.journeyLine.providerSid})
    ]);
    const facts=forwardingFacts(owner,line);
    const originalLine=!a.journeyLine.publicNumber || (owner?.forwardFromNumber===a.journeyLine.publicNumber&&owner.forwardingCarrier===a.journeyLine.carrier);
    const latest=facts.configured && originalLine && await db.collection('journeylineprobes').findOne({ownerId:String(b._id),revision:facts.revision},{sort:{createdAt:-1,_id:-1}});
    if(latest?.direction==='restoration' && latest.state==='VERIFIED' && (!a.journeyLine.simRef||latest.simRef===a.journeyLine.simRef)){
     restoration='VERIFIED';
     restorationEvidenceMode=latest.evidenceMode||'UNCLASSIFIED';
    }
   }
  }
  return {receiptId:a.exitReceiptId,state:a.cancellationState||'PENDING',submittedAt:a.cancellationRequestedAt,
   confirmedServiceEndAt:a.cancellationState==='CONFIRMED'?(a.status==='ENDED'?a.serviceEndsAt:a.cancellationEffectiveAt)||null:null,
   serviceEnded:a.status==='ENDED',number:a.journeyLine?.phoneNumber||null,
   ...(a.journeyLine?.publicNumber?{publicNumber:a.journeyLine.publicNumber,bridgeNumber:a.journeyLine.phoneNumber,simRef:a.journeyLine.simRef,carrier:a.journeyLine.carrier,mode:a.journeyLine.mode,restorationPath:'/api/phone/verification/restoration/guidance'}:{}),
   release:release?{state:release.status,deadline:release.releaseAt}:null,
   restoration,restorationEvidenceMode};
 }
 async observeScheduledCancellation(sub,schedule){
  const id=typeof sub?.schedule==='string'?sub.schedule:sub?.schedule?.id;
  const end=sub?.current_period_end;
  if(!/^sub_sched_[a-zA-Z0-9]+$/.test(id||'')||schedule?.id!==id||schedule.customer!==sub.customer||
    schedule.subscription!==sub.id||schedule.status!=='active'||schedule.end_behavior!=='cancel'||!Number.isInteger(end)||
    schedule.current_phase?.end_date!==end||!Array.isArray(schedule.phases)||!schedule.phases.length||
    schedule.phases.at(-1)?.end_date!==end||schedule.phases.some(p=>!Number.isInteger(p.end_date)||p.end_date>end))return false;
  const r=await this.repository.db.collection('billingcommercialaccounts').updateOne({
   businessId:sub.metadata?.barberId,stripeSubscriptionId:sub.id,stripeCustomerId:sub.customer,activationBinding:sub.metadata?.commercialBinding,
   'terms.version':sub.metadata?.commercialOffer,cancellationState:'PENDING',providerPeriodEndsAt:new Date(end*1000),status:{$ne:'ENDED'}
  },{$set:{cancellationState:'CONFIRMED',cancelAtPeriodEnd:true,cancellationEffectiveAt:new Date(end*1000),cancellationProof:'STRIPE_SCHEDULE_RETRIEVE'}});
  return r.matchedCount===1;
 }
 async stop(accountId){const b=await this.owner(accountId,false);const a=await this.boundAccount(b);if(!['ACTIVATION_PENDING','TRIALING','ACTIVE','RECOVERY'].includes(a.status))throw fail('AI_NOT_ACTIVATED');await this.repository.db.collection('billingcommercialaccounts').updateOne({businessId:String(b._id)},{$set:{stopped:true,stoppedAt:this.now()}});const registrations=this.repository.db.collection('retellcallregistrations');const open={businessId:String(b._id),status:{$in:['OBSERVED','REGISTERING','START_OBSERVED','REGISTERED','ACTIVE']}};
 let active;
 if(this.pilotStopTracking){
  await registrations.updateMany(open,{$set:{status:'SUPERSEDED',commercialStopRequested:true},$inc:{revision:1}});
  active=await registrations.find({businessId:String(b._id),status:'SUPERSEDED',commercialStopRequested:true,commercialStopConfirmed:{$ne:true}},{projection:{_id:1}}).limit(101).toArray();
 }else{
  active=await registrations.find(open,{projection:{_id:1}}).limit(101).toArray();
  await registrations.updateMany(open,{$set:{status:'SUPERSEDED'},$inc:{revision:1}});
 }
 const parentCallIds=active.map(x=>x._id).filter(x=>/^CA[a-f0-9]{32}$/.test(x));
 const transport=await this.stopCalls?.({businessId:String(b._id),parentCallIds})||{dispatch:'UNAVAILABLE',completion:'NOT_CONFIRMED'};
 if(this.pilotStopTracking&&transport.completion==='CONFIRMED'&&parentCallIds.length)
  await registrations.updateMany({businessId:String(b._id),_id:{$in:parentCallIds},commercialStopRequested:true},{$set:{commercialStopConfirmed:true}});
 return {aiAnswering:'NEW_AI_CALLS_BLOCKED',toolAuthority:'REVOKED',activeCallStop:transport,billingCanceled:false};}
 async hasServiceAccess(accountId){
  const owner=await this.owner(accountId,false);
  return billingEntitled(await this.boundAccount(owner),this.now());
 }
 async status(accountId){
  const b=await this.owner(accountId,false),a=await this.boundAccount(b),value=this.public(a);
  if(this.answering){value.answering=await this.answering.read(accountId,accountId);value.aiAnsweringEligible=value.aiAnsweringEligible&&value.answering.answeringEnabled;}
  if(this.walkthroughActivationAction===true&&a.status==='PAYMENT_METHOD_VERIFIED'){
   let canActivateTrial=false;
   if(this.salesEnabled&&!a.trialUsed&&!a.stopped&&+new Date(a.phoneAuthorityExpiresAt)>+this.now()){
    try{await this.admit?.(b);await this.verifyPendingIdentity(b,a);canActivateTrial=operational(await this.phoneState(b),a.terms.version);}catch{/* deny on incomplete verification */}
   }
   value.actions={...value.actions,canActivateTrial};
   if(canActivateTrial)value.nextAction='ACTIVATE_TRIAL';
  }
  return value;
 }
 async operationStatus(accountId,kind,key){
  const b=await this.owner(accountId,false);
  if(!['setup','activate','cancel'].includes(kind))throw fail('INVALID_ARGUMENTS');
  if(!/^[A-Za-z0-9_-]{16,128}$/.test(key||''))throw fail('IDEMPOTENCY_KEY_REQUIRED');
  const a=await this.boundAccount(b),row=await this.repository.db.collection('idempotencykeys').findOne({barberId:b._id,scope:'commercial.'+kind,key},{projection:{responseBody:1}});
  const payload=row?.responseBody,state=['PENDING','READY','UNKNOWN'].includes(payload?.state)?payload.state:'NOT_RECORDED';
  return {kind,state,setupIntentId:kind==='setup'&&state==='READY'&&/^seti_[A-Za-z0-9]+$/.test(payload.result?.setupIntentId||'')?payload.result.setupIntentId:null,lifecycleStatus:a.status,cancellationState:a.cancellationState||null,grantsReadiness:false,mayCreateReplacement:false};
 }
 async subscriptionEvent(event){const sub=event.data?.object;if(!/^sub_[A-Za-z0-9]+$/.test(sub?.id||''))return false;if(!event.type?.startsWith('customer.subscription.')||!event[retrievedProof]&&!/^evt_[A-Za-z0-9]+$/.test(event.id||''))return false;let found=await this.repository.db.collection('billingcommercialaccounts').findOne({stripeSubscriptionId:sub.id});
 if(!found&&isCommercialOfferVersion(sub.metadata?.commercialOffer)){const pending=await this.repository.account(sub.metadata.barberId);if(pending?.terms.version===sub.metadata.commercialOffer&&pending?.status==='ACTIVATION_PENDING'&&pending.activationBinding===sub.metadata.commercialBinding&&pending.stripeCustomerId===sub.customer&&Object.values(pending.priceIds||{}).includes(sub.items?.data?.[0]?.price?.id)){
 const result=await this.repository.db.collection('billingcommercialaccounts').findOneAndUpdate({_id:pending._id,status:'ACTIVATION_PENDING',stripeSubscriptionId:{$exists:false}},{$set:{stripeSubscriptionId:sub.id}},{returnDocument:'after'});found=result||await this.repository.db.collection('billingcommercialaccounts').findOne({stripeSubscriptionId:sub.id});}
 if(!found&&pending)throw fail('BILLING_BINDING_PENDING');}if(!found)return false;
 return this.repository.transaction(async({session,accounts,outbox,events})=>{if(await events.findOne({_id:event.id},{session}))return true;const a=await accounts.findOne({_id:found._id},{session});
 if(sub.customer!==a.stripeCustomerId||sub.metadata?.commercialOffer!==a.terms.version||sub.metadata?.barberId!==a.businessId||sub.metadata?.commercialBinding!==a.activationBinding)throw fail('PROVIDER_BINDING_MISMATCH');
 if(!Number.isInteger(event.created))throw fail('PROVIDER_EVENT_INVALID');
 if(a.lastEventCreated>event.created)return true;if(!event[retrievedProof]&&a.lastEventCreated===event.created&&a.lastEventId!==event.id){a.reconciliationRequired=true;a.reconciliationReason='PROVIDER_EVENT_CONFLICT';await accounts.replaceOne({_id:a._id},a,{session});return true;}
 if(a.reconciliationReason==='PROVIDER_EVENT_CONFLICT'){a.reconciliationRequired=false;a.reconciliationReason=null;}
 const status=event.type==='customer.subscription.deleted'?'canceled':sub.status,ends=Number(sub.current_period_end)*1000;
 if(!Number.isFinite(ends)||ends<=0)throw fail('PROVIDER_PERIOD_REQUIRED');
 if(a.priceIds&&!Object.values(a.priceIds).includes(sub.items?.data?.[0]?.price?.id))throw fail('PROVIDER_PRICE_MISMATCH');
 if(status==='trialing'&&a.expectedTrialEnd&&sub.trial_end!==a.expectedTrialEnd)throw fail('PROVIDER_TRIAL_PERIOD_MISMATCH');
 a.status={trialing:'TRIALING',active:'ACTIVE',past_due:'RECOVERY',canceled:'ENDED'}[status]||'INCOMPLETE';if(['ACTIVE','RECOVERY'].includes(a.status)&&(!a.paidCycles||Number.isInteger(sub.current_period_start)&&a.paidPeriodStart<sub.current_period_start))a.paidAllowancePending=true;if(a.status==='ACTIVE')a.recoveryEndsAt=null;a.lastEventCreated=event.created;a.lastEventId=event.id;a.cancelAtPeriodEnd=!!sub.cancel_at_period_end||Number.isInteger(sub.cancel_at)&&sub.cancel_at===sub.current_period_end||a.cancellationProof==='STRIPE_SCHEDULE_RETRIEVE'&&+a.cancellationEffectiveAt===ends&&(a.scheduleId?sub.schedule===a.scheduleId:typeof sub.schedule==='string');if(a.cancelAtPeriodEnd)a.cancellationEffectiveAt=new Date(ends);a.serviceEndsAt=new Date(status==='canceled'?Math.min(ends,(sub.ended_at||event.created)*1000):ends);if(a.cancelAtPeriodEnd||status==='canceled')a.cancellationState='CONFIRMED';else if(a.cancellationEffectiveAt&&a.cancellationState==='CONFIRMED'){a.reconciliationRequired=true;a.reconciliationReason='CANCELLATION_PROVIDER_DRIFT';}a.trialStartedAt=sub.trial_start?new Date(sub.trial_start*1000):a.trialStartedAt||null;a.trialEndsAt=sub.trial_end?new Date(sub.trial_end*1000):null;a.providerPeriodStartsAt=sub.current_period_start?new Date(sub.current_period_start*1000):null;a.providerPeriodEndsAt=new Date(ends);
 if(a.status==='TRIALING'&&!a.trialAllowanceGranted){a.includedRemaining=a.terms.trial.seconds;a.periodAllowance=a.terms.trial.seconds;a.trialAllowanceGranted=true;}
 if(a.status==='RECOVERY'){a.recoveryEndsAt=a.recoveryEndsAt||new Date(event.created*1000+3*86400000);a.serviceEndsAt=new Date(Math.min(ends,+a.recoveryEndsAt));await outbox.updateOne({_id:'payment-failed:'+event.id},{$setOnInsert:{businessId:a.businessId,kind:'PAYMENT_FAILURE',channels:['EMAIL','IN_APP'],status:'PENDING',createdAt:this.now()}},{upsert:true,session});}
 if(a.status==='ENDED')a.offboarding=await scheduleJourneyRelease(this.repository.appDb,a,session)||phoneOffboarding({strategy:a.phoneStrategy,serviceEnd:a.serviceEndsAt});
 if(/^[a-f0-9]{24}$/.test(a.businessId)){
 const barberId=new Types.ObjectId(a.businessId);
 await this.repository.db.collection('subscriptions').updateOne({stripeSubscriptionId:sub.id},{$set:{barber:barberId,stripeCustomerId:a.stripeCustomerId,stripeSubscriptionId:sub.id,status:['trialing','active','past_due','canceled'].includes(status)?status:'incomplete',priceId:sub.items?.data?.[0]?.price?.id||null,providerVerifiedAt:this.now(),providerEventCreated:event.created,providerEventId:event.id,reconciliationRequired:false,gracePeriodEndsAt:a.status==='TRIALING'?a.trialEndsAt:a.recoveryEndsAt||null,commercialOfferVersion:a.terms.version,commercialPaidPeriodVerified:!a.paidAllowancePending,currentPeriodEndsAt:a.serviceEndsAt}},{upsert:true,session});
 await this.repository.db.collection('barbers').updateOne({_id:barberId},{$set:{stripeCustomerId:a.stripeCustomerId,stripeSubscriptionId:sub.id,subscriptionStatus:status}},{session});
 }
 await events.insertOne({_id:event.id,kind:'SUBSCRIPTION',source:event[retrievedProof]?'STRIPE_RETRIEVE':'SIGNED_WEBHOOK',businessId:a.businessId,created:event.created},{session});await accounts.replaceOne({_id:a._id},a,{session});return true;});}
 async invoicePaid(event){const i=event.data?.object;if(event.type!=='invoice.paid'||!event[retrievedProof]&&!/^evt_[A-Za-z0-9]+$/.test(event.id||''))return false;if(typeof i?.subscription!=='string'||!/^sub_[A-Za-z0-9]+$/.test(i.subscription))return false;const found=await this.repository.db.collection('billingcommercialaccounts').findOne({stripeSubscriptionId:i.subscription});if(!found){if(isCommercialOfferVersion(i.subscription_details?.metadata?.commercialOffer))throw fail('BILLING_BINDING_PENDING');return false;}
 if(!/^in_[A-Za-z0-9]+$/.test(i?.id||'')||!/^sub_[A-Za-z0-9]+$/.test(i.subscription||'')||i.status!=='paid'||!Number.isSafeInteger(i.amount_paid)||i.amount_paid<0||i.currency!=='usd')throw fail('PROVIDER_INVOICE_INVALID');
 return this.repository.transaction(async({session,accounts,events,capacity})=>{
 const a=await accounts.findOne({_id:found._id},{session});if(i.customer!==a.stripeCustomerId)throw fail('PROVIDER_BINDING_MISMATCH');const period=i.lines?.data?.find(l=>l.type==='subscription'&&l.period)?.period;if(!period||!Number.isInteger(period.start)||!Number.isInteger(period.end)||period.end<=period.start)throw fail('PROVIDER_PERIOD_REQUIRED');
 const id='paid:'+i.id;if(await events.findOne({_id:id},{session}))return true;const line=i.lines?.data?.find(l=>l.type==='subscription'&&l.period);
 const nextCycle=(a.paidCycles||0)+1;const expectedPrice=['PROMISED','CONSUMED'].includes(a.launchState)&&nextCycle<=3?a.priceIds?.intro:a.priceIds?.standard;if(i.amount_paid>0&&expectedPrice&&line.price?.id!==expectedPrice)throw fail('INVOICE_PRICE_RECONCILIATION_REQUIRED');if(await events.findOne({_id:id},{session}))return true;
 // Trial zero invoices never consume a discounted paid cycle or paid allowance.
 if(i.amount_paid<=0){await events.insertOne({_id:id,kind:'ZERO_INVOICE',businessId:a.businessId},{session});return true;}
 if(this.pilotStopTracking&&a.cancellationEffectiveAt&&period.start>=+new Date(a.cancellationEffectiveAt)/1000){a.reconciliationRequired=true;a.reconciliationReason='PAID_AFTER_CONFIRMED_CANCELLATION';await events.insertOne({_id:id,kind:'PAID_AFTER_CONFIRMED_CANCELLATION',businessId:a.businessId},{session});await accounts.replaceOne({_id:a._id},a,{session});return true;}
 if(!['subscription_create','subscription_cycle'].includes(i.billing_reason))throw fail('INVOICE_RECONCILIATION_REQUIRED');
 if(a.paidPeriodStart!==undefined&&period.start<a.paidPeriodStart)throw fail('INVOICE_RECONCILIATION_REQUIRED');
 if(a.paidPeriodStart===period.start)throw fail('DUPLICATE_PAID_PERIOD_REVIEW');
 a.paidAllowancePending=false;a.paidCycles=(a.paidCycles||0)+1;a.paidPeriodStart=period.start;a.periodAllowance=a.terms.includedSeconds;a.includedRemaining=a.terms.includedSeconds;a.serviceEndsAt=new Date(period.end*1000);
 if(a.launchState==='PROMISED'){a.launchState='CONSUMED';await capacity.updateOne({_id:'first100'},{$inc:{held:-1,consumed:1}},{session});}
 if(/^[a-f0-9]{24}$/.test(a.businessId))await this.repository.db.collection('subscriptions').updateOne({stripeSubscriptionId:a.stripeSubscriptionId},{$set:{commercialPaidPeriodVerified:true,currentPeriodEndsAt:a.serviceEndsAt}},{session});
 await events.insertOne({_id:id,kind:'PAID_PERIOD',source:event[retrievedProof]?'STRIPE_RETRIEVE':'SIGNED_WEBHOOK',businessId:a.businessId,invoiceId:i.id,start:period.start,end:period.end,amountPaid:i.amount_paid,currency:i.currency},{session});await accounts.replaceOne({_id:a._id},a,{session});return true;});}
 async expireReservations({businessId}={}){return this.repository.transaction(async({session,accounts,capacity})=>{const rows=await accounts.find({launchState:'RESERVED',reservationExpiresAt:{$lte:this.now()},...(businessId?{businessId}:{})},{session}).limit(101).toArray();for(const a of rows){await accounts.updateOne({_id:a._id,launchState:'RESERVED'},{$set:{launchState:'EXPIRED',status:'PREACTIVATION_EXPIRED'}},{session});await capacity.updateOne({_id:'first100',held:{$gt:0}},{$inc:{held:-1}},{session});}return {expired:rows.length};});}
 async settleEnded({businessId}={}){return this.repository.transaction(async({session,accounts,capacity,outbox})=>{
 const rows=await accounts.find({status:'ENDED',offboardingQueued:{$ne:true},...(businessId?{businessId}:{})},{session}).limit(100).toArray();
 for(const a of rows){if(a.launchState==='PROMISED'){await capacity.updateOne({_id:'first100',held:{$gt:0}},{$inc:{held:-1}},{session});a.launchState='ENDED_UNPAID';}a.offboardingQueued=true;a.offboarding=a.offboarding||phoneOffboarding({strategy:a.phoneStrategy,serviceEnd:a.serviceEndsAt});
 await outbox.updateOne({_id:'offboard:'+a._id},{$setOnInsert:{businessId:a.businessId,kind:'SERVICE_ENDED',channels:['EMAIL','IN_APP'],status:'PENDING',createdAt:this.now()}},{upsert:true,session});await accounts.replaceOne({_id:a._id},a,{session});}return {settled:rows.length};});}

 async invoiceIssue(event){if(!['invoice.payment_failed','invoice.payment_action_required'].includes(event.type))return false;const i=event.data?.object;if(typeof i?.subscription!=='string'||!/^sub_[A-Za-z0-9]+$/.test(i.subscription))return false;const found=await this.repository.db.collection('billingcommercialaccounts').findOne({stripeSubscriptionId:i?.subscription});if(!found)return false;
 return this.repository.transaction(async({session,accounts,events,outbox})=>{if(await events.findOne({_id:event.id},{session}))return true;const a=await accounts.findOne({_id:found._id},{session});if(i.customer!==a.stripeCustomerId||!Number.isInteger(event.created))throw fail('PROVIDER_BINDING_MISMATCH');a.recoveryEndsAt=a.recoveryEndsAt||new Date(event.created*1000+3*86400000);
 await events.insertOne({_id:event.id,businessId:a.businessId,kind:'PAYMENT_ISSUE',invoiceId:i.id},{session});await outbox.updateOne({_id:'invoice-issue:'+i.id},{$setOnInsert:{businessId:a.businessId,kind:event.type==='invoice.payment_action_required'?'PAYMENT_AUTHENTICATION_REQUIRED':'PAYMENT_FAILURE',channels:['EMAIL','IN_APP'],status:'PENDING',createdAt:this.now()}},{session,upsert:true});await accounts.replaceOne({_id:a._id},a,{session});return true;});}

 async observeSubscription(sub){const at=this.now();return this.subscriptionEvent({[retrievedProof]:true,source:'STRIPE_RETRIEVE',id:'observe_'+hash({sub,observedAt:at.toISOString()}),type:sub.status==='canceled'?'customer.subscription.deleted':'customer.subscription.updated',created:Math.floor(+at/1000),data:{object:sub}});}
 async observePaidInvoice(invoice){return this.invoicePaid({[retrievedProof]:true,source:'STRIPE_RETRIEVE',id:'observe_'+hash(invoice),type:'invoice.paid',created:Math.floor(+this.now()/1000),data:{object:invoice}});}

 async abandonPreactivation({businessId}={}){return this.repository.transaction(async({session,accounts,outbox})=>{const rows=await accounts.find({status:'PAYMENT_METHOD_VERIFIED',phoneAuthorityExpiresAt:{$lte:this.now()},...(businessId?{businessId}:{})},{session}).limit(100).toArray();for(const a of rows){if(/^[a-f0-9]{24}$/.test(a.businessId)){const b=await this.repository.db.collection('barbers').findOne({_id:new Types.ObjectId(a.businessId)},{projection:{numberStrategy:1,phoneNumberStrategy:1},session});a.phoneStrategy=b?.numberStrategy||b?.phoneNumberStrategy||a.phoneStrategy;}a.status='PREACTIVATION_PAUSED';a.offboarding=phoneOffboarding({strategy:a.phoneStrategy,serviceEnd:a.phoneAuthorityExpiresAt});await accounts.replaceOne({_id:a._id},a,{session});await outbox.updateOne({_id:'preactivation-paused:'+a._id},{$setOnInsert:{businessId:a.businessId,kind:'PREACTIVATION_PAUSED_REVIEW_NUMBER',channels:['EMAIL','IN_APP'],status:'PENDING',createdAt:this.now()}},{session,upsert:true});}return {paused:rows.length};});}

}
