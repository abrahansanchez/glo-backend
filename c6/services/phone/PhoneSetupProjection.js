import {deriveSetupReadiness} from '../onboardingReadinessService.js';
import {tMobileForwardingActions} from './TMobileForwardingDialer.js';
import {effectiveOwnerSubscription} from '../billing/SubscriptionOffer.js';
import {FORWARDING_CONFIRMATION_PATH,isForwardingOptionalCheckAvailable} from './ForwardingConfirmation.js';
export const phoneError=(code,status=409)=>Object.assign(Error(code),{code,status});
export function requirePhoneStrategy(b,expected){
 if(!b)throw phoneError('ACCOUNT_NOT_FOUND',404);
 if(b.staffOnlyAccount)throw phoneError('OWNER_ACCOUNT_REQUIRED',403);
 if(b.numberStrategy&&b.phoneNumberStrategy&&b.numberStrategy!==b.phoneNumberStrategy)throw phoneError('PHONE_STRATEGY_CONFLICT');
 if((b.numberStrategy||b.phoneNumberStrategy)!==expected)throw phoneError(expected==='forward_existing'?'FORWARDING_STRATEGY_REQUIRED':'NEW_NUMBER_STRATEGY_REQUIRED');
}
export function projectPhoneSetup(b,{assignment=null,subscription,commercial=null,env={},synthetic=true,now=new Date()}={}){
 if(!b||b.staffOnlyAccount)throw phoneError('OWNER_ACCOUNT_REQUIRED',403);
 const strategy=b.numberStrategy||b.phoneNumberStrategy||null;
 if(b.numberStrategy&&b.phoneNumberStrategy&&b.numberStrategy!==b.phoneNumberStrategy)throw phoneError('PHONE_STRATEGY_CONFLICT');
 const r=deriveSetupReadiness(b,{assignment,subscription,env,now});
 const assigned=assignment?.status==='assigned',matches=assigned&&String(assignment.barberId)===String(b._id)&&assignment.role==='inbound_routing'&&assignment.phoneNumber===assignment.numberKey&&assignment.phoneNumber===b.inboundRoutingNumber&&assignment.providerSid===b.inboundRoutingSid;
 const expired=b.forwardingStatus==='verification_pending'&&b.verificationWindowExpiresAt&&+new Date(b.verificationWindowExpiresAt)<=+now;
 const forwarding=r.phone.forwarding,verified=matches&&forwarding.independentlyVerified;
 const serviceReady=commercial?commercial.commercialReady===true:effectiveOwnerSubscription(b,subscription,now).commercialReady&&(b.productType!=='shop'||r.billing.commercialReady);
 const phoneReady=!!matches&&r.phone.ready===true;
 const carrier=b.forwardingCarrier||null,tmobile=['T_MOBILE_US','T-Mobile','t-mobile'].includes(carrier);
 return {contract:'phone-setup-v1',strategy,launchCompatible:['new_number','forward_existing'].includes(strategy),existingBusinessNumber:strategy==='forward_existing'?b.forwardFromNumber||null:null,
  assignedNumber:matches?assignment.phoneNumber:null,assignment:{state:assignment?.status||'not_assigned',consistent:!!matches,failureClass:['retryable','terminal'].includes(assignment?.failureClass)?assignment.failureClass:null,retryAt:assignment?.retryAfter||null},
  service:{commercialReady:serviceReady,answeringEnabled:commercial?.answering?.answeringEnabled===true,phoneReady,receptionistConfigured:!!b.receptionist?.greeting&&['en','es'].includes(b.preferredLanguage)},
  forwarding:strategy==='forward_existing'?{carrier,mode:tmobile?'UNCONDITIONAL':null,state:verified?'VERIFIED':expired?'EXPIRED':b.forwardingStatus==='verification_pending'?'PENDING':'UNVERIFIED',verifiedAt:verified?b.forwardingVerifiedAt:null,openingDialerVerifiesForwarding:false,openingDialerConfirmsForwarding:false,
    ...forwarding,confirmationAction:forwarding.configured?{method:'POST',path:FORWARDING_CONFIRMATION_PATH,businessId:String(b._id),expectedRevision:forwarding.revision}:null,
    optionalCheck:{available:forwarding.configured&&isForwardingOptionalCheckAvailable(env),required:false,method:'POST',path:'/api/phone/forwarding/test'},
    guidance:tmobile?tMobileForwardingActions({destination:matches?assignment.phoneNumber:null,sourceSaved:!!b.forwardFromNumber,synthetic}):{carrier,mode:null,enable:null,disable:null,manualRequired:true,reasonCode:'CARRIER_SPECIFIC_GUIDANCE_REQUIRED'}}:null,
  recovery:{reasonCode:assigned&&!matches?'ASSIGNMENT_PROJECTION_MISMATCH':strategy&&!['new_number','forward_existing'].includes(strategy)?'PHONE_STRATEGY_REVIEW_REQUIRED':assignment?.failureClass==='terminal'?'PROVISIONING_TERMINAL_FAILURE':assignment?.failureClass==='retryable'?'PROVISIONING_RETRYABLE_FAILURE':commercial?.accessReasonCode||null,supportPath:'/api/billing/offboarding',authorityPath:'/api/onboarding/status?contract=mobile-v1'},
  offboarding:{stopAIPath:'/api/billing/answering/stop',cancelSubscriptionPath:'/api/billing/subscription/cancel',action:strategy==='forward_existing'?'DISABLE_CARRIER_FORWARDING':'REVIEW_NUMBER_RETENTION',releaseAuthorized:false,carrierForwardingDisabled:null,uninstallStopsService:false,portingIsForwarding:false},synthetic};
}
