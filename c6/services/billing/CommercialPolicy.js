export const LEGACY_OFFER_VERSION='glo-usd-monthly-20261119-v1';
export const OFFER_VERSION='glo-usd-monthly-20261130-v2';
export const JOURNEY_OFFER_VERSION='glo-usd-individual-20261210-v3';
export function newOfferVersion(product,env={}) {
 return product==='individual'&&env.GLO_JOURNEY_V1_ENABLED==='true'?JOURNEY_OFFER_VERSION:OFFER_VERSION;
}
export const isCommercialOfferVersion=v=>[LEGACY_OFFER_VERSION,OFFER_VERSION,JOURNEY_OFFER_VERSION].includes(v);
export const commercialError=code=>Object.assign(Error(code),{code,reasonCode:code});
export function commercialOffer(product,{version=OFFER_VERSION}={}){
 if(!isCommercialOfferVersion(version)||version===JOURNEY_OFFER_VERSION&&product!=='individual')throw commercialError('ACCEPTED_TERMS_REQUIRED');
 if(!['individual','shop'].includes(product))throw commercialError('PRODUCT_REQUIRED');const shop=product==='shop';
 return {version,product,currency:'usd',interval:'month',trial:{days:version===OFFER_VERSION?14:7,seconds:(shop?100:50)*60,paymentMethodRequired:true,start:'BUSINESS_AND_PHONE_READY'},intro:{unitAmount:shop?19900:7900,paidCycles:3,limitBusinesses:100,sharedAcrossProducts:true},standard:{unitAmount:shop?24900:9900},includedSeconds:(shop?750:250)*60,seats:shop?5:1,locations:1,numbers:1,topup:{unitAmount:3500,seconds:6000,expiryDays:90,automatic:false,requiresActive:true},rollover:false,consumeOrder:'INCLUDED_THEN_PURCHASED',renewal:'AUTOMATIC_MONTHLY',cancellation:'END_OF_TRIAL_OR_PAID_PERIOD',paymentRecoveryDays:3,refund:'NO_AUTOMATIC_PRORATION_REVIEW_EXCEPTIONS',tax:'CONFIGURATION_AND_JURISDICTION_REVIEW_REQUIRED',retentionTargetDays:version===JOURNEY_OFFER_VERSION?6:30};
}
export function scheduleRequest({customer,paymentMethod,product,prices,launch,now=new Date(),businessId,binding,terms}){
 const offer=terms||commercialOffer(product);if(!isCommercialOfferVersion(offer.version)||offer.product!==product||![7,14].includes(offer.trial?.days))throw commercialError('ACCEPTED_TERMS_REQUIRED');if(!/^cus_[A-Za-z0-9]+$/.test(customer||'')||!/^pm_[A-Za-z0-9]+$/.test(paymentMethod||'')||!/^price_[A-Za-z0-9]+$/.test(prices?.standard||'')||launch&&!/^price_[A-Za-z0-9]+$/.test(prices?.intro||''))throw commercialError('PRICE_CONFIGURATION_REQUIRED');
 const end=Math.floor(+now/1000)+offer.trial.days*86400,metadata={barberId:businessId,commercialOffer:offer.version,product,commercialBinding:binding};
 return {customer,start_date:'now',end_behavior:'release',metadata,default_settings:{default_payment_method:paymentMethod},phases:[{items:[{price:launch?prices.intro:prices.standard,quantity:1}],end_date:end,trial_end:end,metadata},...(launch?[{items:[{price:prices.intro,quantity:1}],iterations:3,metadata}]:[]),{items:[{price:prices.standard,quantity:1}],iterations:1,metadata}]};
}
export function phoneOffboarding({strategy,carrier,carrierGuides={},serviceEnd,forwardingState}){
 return {serviceEnd,retentionReviewAt:new Date(+new Date(serviceEnd)+30*86400000),releaseAuthorized:false,state:'RETAIN_PENDING_REVIEW',action:strategy==='forward_existing'?'DISABLE_CARRIER_FORWARDING':strategy==='new_number'?'NUMBER_RETENTION_OR_PORT_OUT':'PHONE_STRATEGY_REVIEW_REQUIRED',instructions:!['new_number','forward_existing'].includes(strategy)?'Review the saved phone setup with support before changing forwarding or number ownership.':strategy==='forward_existing'?(carrierGuides[carrier]||'Contact your carrier to disable forwarding. Confirm with your carrier; Glo cannot verify this here.'):'Review number retention and port-out options with support.',forwardingState:forwardingState||'UNKNOWN',instructionsDelivered:false,ownerConfirmed:false,carrierVerifiedDisabled:false};
}
export function safeTransfer({destination,source,routing,chain=[],afterHours=false,allowAfterHours=false}){
 if(afterHours&&!allowAfterHours)return {action:'MESSAGE'};
 if(!/^\+[1-9]\d{7,14}$/.test(destination||'')||[source,routing,...chain].includes(destination)||chain.length>=1)throw commercialError('UNSAFE_TRANSFER');
 return {action:'TRANSFER_REQUIRES_MEASURED_ALLOWANCE',enabled:false,destination};
}
export function unitEconomics({product,retellPerMinute,carrierPerMinute,numberMonthly,messaging=0,other=0}){
 const o=commercialOffer(product),values=[retellPerMinute,carrierPerMinute,numberMonthly,messaging,other];if(values.some(v=>typeof v!=='number'||!Number.isFinite(v)||v<0))return {status:'CONFIGURED_COSTS_UNAVAILABLE',actualCost:null};
 const variable=(o.includedSeconds/60)*(retellPerMinute+carrierPerMinute)+numberMonthly+messaging+other;
 return {status:'INPUT_RATE_ESTIMATE_NOT_INVOICE',variableUsd:variable,introMarginBeforePaymentFees:o.intro.unitAmount/100-variable,standardMarginBeforePaymentFees:o.standard.unitAmount/100-variable};
}

export function validPreactivation(barber,authority,now=new Date()){
 return authority?.authorized===true&&authority.businessId===String(barber?._id)&&authority.maxNumbers===1&&authority.aiAnswering===false&&+new Date(authority.expiresAt)>+now;
}

export const commercialCodes=new Set(['NUMBER_LOAN_UNAVAILABLE','LINE_VERIFICATION_UNAVAILABLE','NUMBER_SELECTION_REQUIRED','FORWARDING_SUPPORT_EXPIRED','FORWARDING_CONFIGURATION_CHANGED','ACCEPTED_OFFER_REQUIRED', 'ACCEPTED_TERMS_REQUIRED', 'ACTIVE_SUBSCRIPTION_REQUIRED', 'AI_ALLOWANCE_EXHAUSTED', 'AI_CAPACITY_INSUFFICIENT_FOR_BOUNDED_CALL', 'AI_NOT_ACTIVATED', 'AI_SERVICE_UNAVAILABLE', 'BILLING_BINDING_PENDING', 'BILLING_INDEX_REQUIRED', 'BILLING_OPERATION_FAILED', 'BILLING_RECONCILIATION_REQUIRED', 'BUSINESS_IDENTITY_ALREADY_BOUND', 'CALL_BINDING_MISMATCH', 'CALL_BINDING_REQUIRED', 'CALL_BOUND_REQUIRED', 'CANARY_NOT_ADMITTED', 'COMMERCIAL_AI_STOPPED', 'COMMERCIAL_COLLECTION_REQUIRED', 'COMMERCIAL_DISABLED', 'COMMERCIAL_INDEX_REQUIRED', 'COMMERCIAL_SALES_DISABLED', 'DUPLICATE_PAID_PERIOD_REVIEW', 'EMAIL_DEADLINE', 'EXISTING_SUBSCRIPTION_REVIEW_REQUIRED', 'EXPLICIT_CONFIRMATION_REQUIRED', 'EXPLICIT_PURCHASE_CONFIRMATION_REQUIRED', 'IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_KEY_REQUIRED', 'INVALID_ARGUMENTS', 'INVALID_DEADLINE', 'INVALID_LIMIT', 'INVALID_REQUEST', 'INVOICE_PRICE_RECONCILIATION_REQUIRED', 'INVOICE_RECONCILIATION_REQUIRED', 'LAUNCH_CAPACITY_RECONCILIATION_REQUIRED', 'OFFBOARDING_NOT_AVAILABLE', 'FORWARDING_REVISION_CONFLICT', 'OFFER_RESERVATION_EXPIRED', 'OFFER_AVAILABILITY_CHANGED', 'OWNER_ACCOUNT_REQUIRED', 'PACK_NOT_FOUND', 'PAYMENT_BINDING_MISMATCH', 'PAYMENT_METHOD_REQUIRED', 'PHONE_NOT_OPERATIONAL', 'PREACTIVATION_EXPIRED', 'PREACTIVATION_NOT_AVAILABLE', 'PRICE_CONFIGURATION_REQUIRED', 'PRICE_MISMATCH', 'PRODUCT_CHANGE_REVIEW_REQUIRED', 'PRODUCT_REQUIRED', 'PROVIDER_BINDING_MISMATCH', 'PROVIDER_CONTRACT_INVALID', 'PROVIDER_EVENT_INVALID', 'PROVIDER_INVOICE_INVALID', 'PROVIDER_PERIOD_REQUIRED', 'PROVIDER_TRIAL_PERIOD_MISMATCH', 'OFFER_COMPATIBILITY_REQUIRED', 'PROVIDER_PRICE_MISMATCH', 'PROVIDER_RESPONSE_INVALID', 'PURCHASE_AUTHORIZATION_REQUIRED', 'RECONCILIATION_PAGE_LIMIT', 'SCREENED_CALL_REQUIRED', 'TAX_CONFIGURATION_REVIEW_REQUIRED', 'TRANSFER_USAGE_RECONCILIATION_REQUIRED', 'UNAUTHORIZED', 'UNEXPECTED_COMMERCIAL_TTL', 'UNSAFE_TRANSFER', 'USAGE_CALL_ID_REQUIRED', 'USAGE_FACTS_REQUIRED', 'USAGE_PROVIDER_DUPLICATE', 'USAGE_RECONCILIATION_REQUIRED', 'VERIFIED_BUSINESS_IDENTITY_REQUIRED']);

export function commercialAccess(a,now=new Date()){
 let reasonCode=null;
 if(!a)reasonCode='ACCEPTED_OFFER_REQUIRED';
 else if(a.status!=='ENDED'&&a.cancellationState==='CONFIRMED'&&a.cancellationEffectiveAt&&+new Date(a.cancellationEffectiveAt)<=+now)reasonCode='SERVICE_PERIOD_EXPIRED';
 else if(a.reconciliationRequired)reasonCode='BILLING_RECONCILIATION_REQUIRED';
 else if(a.paidAllowancePending)reasonCode=a.status==='RECOVERY'?'PAYMENT_FAILED_INVOICE_REQUIRED':'PAID_INVOICE_PENDING';
 else if(a.status==='RECOVERY'&&!(+new Date(a.recoveryEndsAt)>+now))reasonCode='PAYMENT_RECOVERY_EXPIRED';
 else if(!['TRIALING','ACTIVE','RECOVERY'].includes(a.status))reasonCode=a.status==='ENDED'?'SUBSCRIPTION_ENDED':'COMMERCIAL_NOT_ACTIVATED';
 else if(a.status==='TRIALING'&&a.trialEndsAt&&+new Date(a.trialEndsAt)<=+now)reasonCode='TRIAL_EXPIRED';
 else if(!(+new Date(a.serviceEndsAt)>+now))reasonCode=a.status==='TRIALING'?'TRIAL_EXPIRED':'SERVICE_PERIOD_EXPIRED';
 return {eligible:reasonCode===null,reasonCode};
}
export function billingEntitled(a,now=new Date()){return commercialAccess(a,now).eligible;}
