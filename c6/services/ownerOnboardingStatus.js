import {completionEvidence,dashboardAction,savedCompletion} from './dashboard/JourneyCompletion.js';
import {calendarProjection,implicitOwnerCalendar,bookingIdentity} from './booking/staff/CalendarIdentity.js';
import {savedForwardingChoice,supportedForwarding} from './phone/JourneyForwarding.js';
import {journeyCalendarProgress} from './journeyCalendarProgress.js';
import {validPreactivation,JOURNEY_OFFER_VERSION} from './billing/CommercialPolicy.js';
import {persistedConfigurationCompletion} from './premiumIndividualOnboardingService.js';
import {createBusinessCanary} from './booking/BusinessCanary.js';
import {deriveSetupReadiness,hasBookableCatalogueFacts,bookableCatalogueIssues} from './onboardingReadinessService.js';
import {subscriptionOffers,ownerSubscription,effectiveOwnerSubscription} from './billing/SubscriptionOffer.js';
import {FORWARDING_CONFIRMATION_PATH} from './phone/ForwardingConfirmation.js';
export function nextOnboardingAction(readiness,{subscription,offer,staffOnly=false}={}){
 if(staffOnly)return {type:'SELECT_WORKSPACE',method:'GET',path:'/api/booking/v1/workspaces'};
 const state=readiness.clientSetupState;
 if(!readiness.enabled&&!readiness.readiness.live)return {type:'SETUP_NOT_ENABLED',method:null,path:null};
 if(!readiness.billing.commercialReady)return subscription&& !String(subscription.stripeSubscriptionId||'').startsWith('trial_')?{type:'MANAGE_BILLING',method:'POST',path:'/api/billing/portal'}:{type:'OFFER_NOT_APPROVED',method:'GET',path:'/api/billing/offers'};
 if(state==='unsafe_phone_recovery'||state==='provisioning_terminal_failure')return {type:'CONTACT_SUPPORT',method:null,path:null};
 if(state==='provisioning_retryable_failure')return {type:'RETRY_ASSIGNMENT',method:'POST',path:'/api/number/assign',notBefore:readiness.phone.provisioningRetryAfter};
 if(state==='provisioning')return {type:'WAIT_FOR_ASSIGNMENT',method:'GET',path:'/api/phone/setup/readiness'};
 if(!readiness.business.complete)return {type:'COMPLETE_BUSINESS_SETUP',method:readiness.product.productType==='shop'?'GET':'GET',path:readiness.product.productType==='shop'?'/api/booking/v1/shop/setup':'/api/phone/setup/premium-individual'};
 if(!readiness.phone.phoneSetupIntentId&&!readiness.readiness.live)return {type:'START_PHONE_SETUP',method:'POST',path:'/api/phone/setup/start'};
 if(!readiness.phone.strategy)return {type:'CHOOSE_NUMBER_STRATEGY',method:'POST',path:'/api/phone/number-strategy'};
 if(readiness.phone.provisioningStatus==='assigned'&&!readiness.phone.assigned)return {type:'RECONCILE_ASSIGNMENT',method:'POST',path:'/api/number/assign'};
 if(!readiness.phone.assigned)return {type:'ASSIGN_NUMBER',method:'POST',path:'/api/number/assign'};
 if(readiness.phone.strategy==='forward_existing'&&!readiness.phone.ready)return readiness.phone.forwarding?.configured?{type:'CONFIRM_FORWARDING',method:'POST',path:FORWARDING_CONFIRMATION_PATH,expectedRevision:readiness.phone.forwarding.revision}:{type:'CONFIGURE_FORWARDING',method:'PUT',path:'/api/phone/forwarding/configuration'};
 return {type:readiness.readiness.live?'READY':'REVIEW_SETUP',method:null,path:null};
}
export function phonePreactivationProjection(barber,r,authority,{now=new Date(),currentPhoneState=null}={}){
 const actions={...r.actions,canStartPhoneSetup:false,canChooseStrategy:false};
 const result=nextAction=>({readiness:{...r,actions},nextAction});
 if(!validPreactivation(barber,authority,now))return result({type:'REVIEW_BILLING',method:'GET',path:'/api/billing/subscription/lifecycle'});
 if(!r.enabled)return result({type:'SETUP_NOT_ENABLED',method:null,path:null});
 const missing=bookableCatalogueIssues(barber),codes={profile:'BUSINESS_PROFILE_REQUIRED',services:'BOOKABLE_SERVICE_REQUIRED',hours:'BUSINESS_HOURS_REQUIRED',greeting:'RECEPTIONIST_GREETING_REQUIRED',language:'RECEPTIONIST_LANGUAGE_REQUIRED'};
 for(const field of r.business.incomplete||[])if(field!=='services'||!missing.length)missing.push({code:codes[field]||'BUSINESS_CONFIGURATION_REQUIRED',field:'business.'+field});
 if(!r.business.complete||missing.length)return result({type:'COMPLETE_BUSINESS_SETUP',method:'GET',path:barber.productType==='shop'?'/api/booking/v1/shop/setup':'/api/phone/setup/premium-individual',reasonCode:'BUSINESS_PREREQUISITES_INCOMPLETE',missingPrerequisites:missing});
 if(r.phone.ready&&currentPhoneState&&currentPhoneState.businessComplete===false)return result({type:'CONFIGURE_STAFF',method:'GET',path:'/api/booking/v1/businesses/'+barber._id+'/calendars'});
 const state=r.phone.provisioningStatus==='failed'?(r.phone.provisioningFailureClass==='terminal'?'provisioning_terminal_failure':'provisioning_retryable_failure'):r.phone.provisioningStatus==='provisioning'?'provisioning':r.clientSetupState;
 const blocked=['provisioning','provisioning_terminal_failure','provisioning_retryable_failure','unsafe_phone_recovery'].includes(state);
 actions.canStartPhoneSetup=!blocked&&!r.phone.phoneSetupIntentId&&!r.phone.ready;actions.canChooseStrategy=!blocked&&!!r.phone.phoneSetupIntentId;
 if(r.phone.ready&&currentPhoneState?.businessComplete)return result({type:'ACTIVATE_TRIAL',method:'POST',path:'/api/billing/subscription/activate'});
 return result(nextOnboardingAction({...r,clientSetupState:state,billing:{...r.billing,commercialReady:true}}));
}
export function ownedNumberDetails(b,assignment,phone){
 const assigned=b.staffOnlyAccount!==true&&phone.assigned;
 return {assigned,value:assigned?(assignment?.phoneNumber||b.inboundRoutingNumber||b.twilioNumber||b.assignedTwilioNumber||b.forwardToNumber||null):null,strategy:phone.strategy,status:assignment?.status||null,source:assignment?'ASSIGNMENT_RECORD':assigned?'LEGACY_MIRROR_UNVERIFIED':'NONE',forwardingStatus:phone.forwardingStatus,forwardingVerified:phone.assigned&&phone.forwarding?.independentlyVerified===true,forwardingVerifiedAt:phone.forwarding?.independentlyVerifiedAt??null,...(phone.strategy==='forward_existing'?{forwardingOwnerConfirmed:phone.forwarding?.ownerConfirmed===true,forwardingSetupState:phone.forwarding?.setupState??'NOT_CONFIGURED'}:{})};
}
export function createOwnerOnboardingHandlers({Barber,Subscription,Assignment,env={},now=()=>new Date(),admissionNow=now,billingReviewOwner,identitySetupOnly=false}){
 const run=(fn,{includeCommercialProjection=true,resume=false}={})=>async(req,res)=>{let receipt=null;try{const id=req.user?._id||req.user?.id;if(!id)return res.status(401).json({code:'UNAUTHORIZED'});const b=await Barber.findById(id).lean();if(!b)return res.status(404).json({code:'BARBER_NOT_FOUND'});if(resume)receipt=savedCompletion(b);const commercial=req.app?.locals?.commercialBilling?.service;
 const accountId=String(b._id);
 const commercialProjection=async()=>{
  if(!includeCommercialProjection||!commercial)return {};
  const state=await commercial.repository.account(accountId);
  if(!state)return {};
  const activeJourney=state.terms?.version===JOURNEY_OFFER_VERSION&&['TRIALING','ACTIVE'].includes(state.status)&&billingReviewOwner!==accountId;
  const [c,calendarResult]=await Promise.all([
   commercial.status(accountId),
   activeJourney?journeyCalendarProgress(Barber.db.db,accountId,{deviceId:req.query?.deviceId}).then(value=>({value}),error=>({error})):null
  ]);
  return {state,c,calendarResult};
 };
 const [payload,{state,c,calendarResult}]=await Promise.all([fn(b),commercialProjection()]);
 if(includeCommercialProjection&&commercial&&payload.data){if(state){payload.data.commercial=c;
   const keep=state.terms?.version===JOURNEY_OFFER_VERSION && ['PREACTIVATION','PAYMENT_METHOD_VERIFIED','PREACTIVATION_PAUSED'].includes(c.status)
    ?await savedForwardingChoice(Barber.db.db,b._id):null;
   if(keep&&!supportedForwarding(keep,commercial.now()))
    payload.data.nextAction={type:'RECHECK_CARRIER_SUPPORT',method:'POST',path:'/api/number/options/keep',optionId:keep.optionId,
     publicNumber:keep.publicNumber,carrier:keep.carrier,mode:keep.mode,simRef:keep.simRef};
   else if(billingReviewOwner===String(b._id)&&['TRIALING','ACTIVE'].includes(c.status))payload.data.nextAction={type:'REVIEW_BILLING',method:'GET',path:'/api/billing/subscription/lifecycle'};
   else if(state.terms?.version===JOURNEY_OFFER_VERSION && (['PAYMENT_METHOD_VERIFIED','ACTIVATION_PENDING'].includes(c.status)||c.status==='PREACTIVATION'&&state.journeySetupIntentId))
     payload.data.nextAction={type:'RESUME_NUMBER_CLAIM',method:'POST',path:'/api/number/resume'};
   else if(state.terms?.version===JOURNEY_OFFER_VERSION && ['TRIALING','ACTIVE'].includes(c.status))
   {
     if(calendarResult?.error)throw calendarResult.error;
     const calendar=calendarResult?.value??await journeyCalendarProgress(Barber.db.db,accountId,{deviceId:req.query?.deviceId});
     payload.data.nextAction=calendar.nextAction;
     if(calendar.skipAction&&req.app.locals.guidedLineRequired)payload.data.skipAction=calendar.skipAction;
     if(resume && !receipt && calendar.nextAction.type==='CHECK_DEVICE_REGISTRATION' &&
        await completionEvidence({Barber,owner:b,account:state,calendar,credential:await req.app.locals.journeyVoiceCredential?.(String(b._id)),guidedRequired:req.app.locals.guidedLineRequired===true,allowSimulated:req.app.locals.journeySimulatedCompletion===true}))
      payload.data.nextAction=dashboardAction(String(b._id));
   }
   else if(['PREACTIVATION','PREACTIVATION_PAUSED'].includes(c.status))payload.data.nextAction={type:'SAVE_PAYMENT_METHOD',method:'POST',path:'/api/billing/payment-method/setup'};
 else if(c.status==='ACTIVATION_PENDING')payload.data.nextAction={type:'WAIT_FOR_SERVER_CONFIRMATION',method:'GET',path:'/api/billing/subscription/lifecycle'};
 else if(['TRIALING','ACTIVE','RECOVERY','ENDED','INCOMPLETE'].includes(c.status)&&!c.commercialReady)payload.data.nextAction={type:'REVIEW_BILLING',method:'GET',path:'/api/billing/subscription/lifecycle',reasonCode:c.accessReasonCode||'BILLING_RECONCILIATION_REQUIRED'};
 else if(c.status==='PAYMENT_METHOD_VERIFIED'){
 const authority=await commercial.provisioningAuthority(String(b._id)),r=payload.data.readiness;
 const currentPhoneState=authority.authorized&&r.phone.ready&&r.business.complete?await commercial.phoneState(b):null;
 const projected=phonePreactivationProjection(b,r,authority,{now:commercial.now(),currentPhoneState});payload.data.readiness=projected.readiness;payload.data.nextAction=projected.nextAction;
 }
 }else if(commercial.offerEnvironment?.GLO_JOURNEY_V1_ENABLED==='true' && b.productType==='individual' && !b.staffOnlyAccount &&
           !b.stripeSubscriptionId && !payload.data.number?.assigned && !payload.data.subscription?.commercialReady){
    const complete=persistedConfigurationCompletion(b);
    if(Object.values(complete).every(Boolean)&&hasBookableCatalogueFacts(b)){
     const choice=await Barber.db.db.collection('journeynumberchoices').findOne({_id:String(b._id)});
     payload.data.nextAction=choice?.selected?{type:'REVIEW_OFFER',method:'GET',path:'/api/billing/offers?contract=mobile-billing-v2'}:{type:'SELECT_NUMBER',method:'GET',path:'/api/number/options'};
     if(!choice?.selected&&req.app.locals.forwardingInventory)payload.data.keepNumberAction={type:'KEEP_EXISTING_NUMBER',method:'POST',path:'/api/number/options/keep'};
    }else payload.data.nextAction={type:'COMPLETE_BUSINESS_SETUP',method:'GET',path:'/api/phone/setup/premium-individual'};
 }
 }if(payload.data&&['individual','shop'].includes(b.productType)&&!b.staffOnlyAccount){const rows=b.productType==='individual'?[implicitOwnerCalendar(b)]:(await Barber.db.db.collection('staffcalendars').find({businessId:b._id}).limit(101).toArray()).map(row=>calendarProjection(b,row));const identity=bookingIdentity(b,rows);payload.data.calendarIdentity=identity;payload.data.ownerCalendarId=identity.ownerCalendarId;if(payload.data.nextAction?.type==='READY'&&identity.state!=='READY')payload.data.nextAction={...identity.nextAction,reasonCode:identity.reasonCode};}if(resume&&payload.data){
  if(receipt){
   payload.data.completion=receipt;
   if(['RECOVERY','ENDED','INCOMPLETE'].includes(payload.data.commercial?.status))
    payload.data.nextAction={type:'REVIEW_BILLING',method:'GET',path:'/api/billing/subscription/lifecycle'};
   else payload.data.nextAction=dashboardAction(receipt.ownerId);
  }else if(identitySetupOnly&&b.productType==='individual'&&!b.staffOnlyAccount)
   payload.data.nextAction={type:'COMPLETE_BUSINESS_SETUP',method:'GET',path:'/api/phone/setup/premium-individual'};
 }
 return res.json(payload);}catch(e){
 const denied=e.code==='OWNER_ACCOUNT_REQUIRED';
 return res.status(denied?403:503).json({code:denied?e.code:'ONBOARDING_STATUS_UNAVAILABLE',...(!denied?{retryable:true}:{}),
  ...(e.code==='PRODUCT_CHANGE_REVIEW_REQUIRED'?{reasonCode:e.code}:{}),
  ...(receipt&&!denied?{completion:receipt,nextAction:dashboardAction(receipt.ownerId)}:{})});}};
 const data=async b=>{
  const [sub,assignment]=await Promise.all([ownerSubscription(Subscription,b),
   Assignment.findOne({barberId:b._id,role:'inbound_routing'}).lean()]);
  const effective=effectiveOwnerSubscription(b,sub,now());
  const copy={...b,subscriptionStatus:effective.status};if(!hasBookableCatalogueFacts(b))copy.services=[];
  // Step views are not persisted receptionist configuration for the new mobile contract.
  if(!b.receptionist?.greeting){const steps=b.onboarding?.stepMap instanceof Map?Object.fromEntries(b.onboarding.stepMap):b.onboarding?.stepMap||{};copy.onboarding={...b.onboarding,stepMap:{...steps,ai_intro:false}};copy.setupCompletedViaCall=false;copy.voiceId=null;copy.voiceSampleUrl=null;}
  const base=deriveSetupReadiness(copy,{assignment,subscription:sub,env,now:now()});
  const admission=b.productType==='shop'?await createBusinessCanary({connection:Barber.db,now:admissionNow}).current(String(b._id)):null;const admitted=b.productType!=='shop'||admission?.capabilities.includes('BOOKING')===true;
  const saved=persistedConfigurationCompletion(b);
  const walkthrough=env.GLO_WALKTHROUGH_EXPLICIT_PROFILE==='true'&&b.productType==='individual'&&!b.staffOnlyAccount;
  const catalogueIssues=walkthrough?bookableCatalogueIssues(b):[];
  const completion=walkthrough?{...saved,profileComplete:base.business.profile,serviceCatalogComplete:saved.serviceCatalogComplete&&catalogueIssues.length===0}:saved;
  const configurationAction=walkthrough&&catalogueIssues.length>0?{type:'COMPLETE_BUSINESS_SETUP',method:'GET',
   path:'/api/phone/setup/premium-individual',reasonCode:'BUSINESS_PREREQUISITES_INCOMPLETE',missingPrerequisites:catalogueIssues}:null;
  const readiness={...base,...completion,phoneReady:base.readiness.phoneReady,phone:{...base.phone,numberStrategy:base.phone.strategy},enabled:base.enabled&&admitted,actions:{...base.actions,canStartPhoneSetup:base.actions.canStartPhoneSetup&&admitted,canChooseStrategy:base.actions.canChooseStrategy&&admitted},readiness:{...base.readiness,...completion,live:base.readiness.live&&admitted}};
  return {activationAdmission:admitted?'ADMITTED':'NOT_ADMITTED',receptionist:{configured:Boolean(b.receptionist?.greeting&&['en','es'].includes(b.preferredLanguage)),liveValidation:'NOT_VERIFIED_HERE'},legacySubscription:sub?{id:String(sub._id),stripeSubscriptionId:sub.stripeSubscriptionId,status:sub.status,startedAt:sub.startedAt,canceledAt:sub.canceledAt||null}:null,number:ownedNumberDetails(b,assignment,readiness.phone),numberStrategy:readiness.phone.strategy,businessId:String(b._id),product:b.productType||'individual',productSelection:{value:b.productType||null,selected:['individual','shop'].includes(b.productType),source:b.productType?'PERSISTED':'LEGACY_DISPLAY_FALLBACK'},subscription:{status:readiness.billing.status,commercialReady:readiness.billing.commercialReady,authority:effective.authority,trialEndsAt:sub?.gracePeriodEndsAt||null,automaticRenewal:effective.authority==='LOCAL_TRIAL_ONLY'?false:'NOT_VERIFIED_HERE'},offer:subscriptionOffers(env).offers.find(v=>v.product===(b.productType==='shop'?'shop':'individual')),readiness,nextAction:configurationAction??nextOnboardingAction(readiness,{subscription:sub,staffOnly:b.staffOnlyAccount===true})};
 };
 const completion=async(req,res)=>{
  const id=req.user?._id||req.user?.id;
  if(!id)return res.status(401).json({code:'UNAUTHORIZED'});
  try{
   const b=await Barber.findById(id).lean();
   if(!b||b.accountDeletedAt||b.staffOnlyAccount||b.productType!=='individual')return res.status(403).json({code:'OWNER_ACCOUNT_REQUIRED'});
   const receipt=savedCompletion(b);
   return res.json({data:{businessId:String(id),completion:receipt,nextAction:receipt?dashboardAction(String(id)):null}});
  }catch{return res.status(503).json({code:'ONBOARDING_STATUS_UNAVAILABLE'});}
 };
 return {completion,assignedNumber:run(async b=>{if(b.staffOnlyAccount)throw Object.assign(Error(),{code:'OWNER_ACCOUNT_REQUIRED'});const assignment=await Assignment.findOne({barberId:b._id,role:'inbound_routing'}).lean();const phone=deriveSetupReadiness(b,{assignment,env,now:now()}).phone;return {data:{businessId:String(b._id),number:ownedNumberDetails(b,assignment,phone)}};},{includeCommercialProjection:false}),resume:run(async b=>{const {legacySubscription,...d}=await data(b);return {data:d};},{resume:true}),billingStatus:run(async b=>{const {legacySubscription,...d}=await data(b);return {isSubscribed:d.subscription.status==='active',subscriptionStatus:d.subscription.status,subscription:legacySubscription,data:d};})};
}
