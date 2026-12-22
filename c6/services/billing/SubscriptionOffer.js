import {commercialOffer,newOfferVersion,isCommercialOfferVersion} from './CommercialPolicy.js';
// Commercial approval is deliberately not inferred from Stripe IDs or historical display defaults.
function approvedSubscriptionOffers(env={},individualVersion) {
 const configured=(product)=>{
  const shop=product==='shop',price=shop?env.GLO_SHOP_STRIPE_PRICE_ID:env.STRIPE_PRICE_ID;
  const raw=shop?env.GLO_SHOP_TRIAL_DAYS:env.TRIAL_DAYS;
  const days=raw!==undefined&&/^(0|[1-9][0-9]{0,2})$/.test(String(raw))&&Number(raw)<=365?Number(raw):null;
  return {stripePriceConfigured:typeof price==='string'&&/^price_[A-Za-z0-9]+$/.test(price),trialDaysConfigured:days,legacyLocalTrialDefaultDays:shop?null:14,checkoutTrialSource:shop?'GLO_SHOP_TRIAL_DAYS':'NO_CHECKOUT_TRIAL_CONFIGURED',trialImplementation:shop?'STRIPE_CHECKOUT':'LOCAL_TRIAL_NO_AUTOMATIC_RENEWAL'};
 };
 const termsFor=product=>commercialOffer(product,{version:product==='individual'&&individualVersion?individualVersion:newOfferVersion(product,env)});
 return {contractVersion:'mobile-billing-v2',offers:['individual','shop'].map(product=>({product,availability:'CONFIGURATION_REQUIRED',offerVersion:termsFor(product).version,approvedOffer:termsFor(product),approval:{state:'COMMERCIAL_MODEL_APPROVED',approvedFields:['commercialModel'],pendingFields:['taxHandling','transferPricing','smsPricing','verifiedBusinessIdentity','providerPriceConfiguration','distributionEligibility'],executionAuthorized:false},terms:{unitAmount:product==='shop'?24900:9900,currency:"usd",billingInterval:"month",includedUsage:{minutes:product==='shop'?750:250,scope:"BUSINESS",rollover:false},overage:{automatic:false,packMinutes:100,unitAmount:3500,expiryDays:90},trialEligibility:"VERIFIED_BUSINESS_REVIEW",trialDays:termsFor(product).trial.days,paymentMethodRequired:true,renewal:"AUTOMATIC_MONTHLY",cancellation:"END_OF_TRIAL_OR_PAID_PERIOD",usageLimits:{trialMinutes:product==='shop'?100:50,barbers:product==='shop'?5:1,numbers:1,locations:1},trialStartTrigger:"BUSINESS_PAYMENT_AND_PHONE_READY",numberRetention:{targetDays:termsFor(product).retentionTargetDays,automaticRelease:false}},implementedConfiguration:configured(product),actions:{checkout:false,startTrial:false,savePaymentMethod:false}}))};
}
// Versioned DTO on the same route; legacy clients never receive new structured term types.
export function subscriptionOffers(env={},options={}){
 const approved=approvedSubscriptionOffers(options.contract==='mobile-billing-v2'?env:{...env,GLO_JOURNEY_V1_ENABLED:'false'},options.contract==='mobile-billing-v2'?options.individualVersion:undefined);if(options.contract==='mobile-billing-v2')return approved;
 return {contractVersion:'mobile-billing-v1',offers:approved.offers.map(o=>({...o,availability:'OWNER_APPROVAL_REQUIRED',offerVersion:null,terms:{unitAmount:null,currency:null,billingInterval:null,includedUsage:null,overage:null,trialEligibility:null,trialDays:14,paymentMethodRequired:null,renewal:null,cancellation:null,usageLimits:null,trialStartTrigger:null,numberRetention:null},approval:{state:'PARTIAL',approvedFields:['trialDays'],pendingFields:['unitAmount','currency','billingInterval','includedUsage','overage','usageLimits','paymentMethodRequired','trialEligibility','trialStartTrigger','renewal','cancellation','numberRetention'],executionAuthorized:false},supersededBy:{contract:'mobile-billing-v2',path:'/api/billing/offers?contract=mobile-billing-v2',reason:'APPROVED_MODEL_REQUIRES_UPDATED_CONTRACT'}}))};
}
export function assertNoUnapprovedOffer(input={},env=process.env,{savedCardOnly=false}={}){
 if(input?.contract==='mobile-v1'||input?.offerVersion!==undefined||input?.offerId!==undefined||(!savedCardOnly&&env.GLO_LEGACY_BILLING_SIGNUP_ENABLED!=='true'))throw Object.assign(Error('OFFER_NOT_APPROVED'),{reasonCode:'OFFER_NOT_APPROVED',code:'OFFER_NOT_APPROVED',status:409});
}
export function effectiveOwnerSubscription(barber,subscription,now=new Date()){
 if(!subscription||String(subscription.barber)!==String(barber._id)||!barber.stripeCustomerId||subscription.stripeCustomerId!==barber.stripeCustomerId)return {status:'incomplete',commercialReady:false,authority:'MISSING_OR_UNBOUND'};
 if(subscription.commercialOfferVersion&&!isCommercialOfferVersion(subscription.commercialOfferVersion))return {status:'incomplete',commercialReady:false,authority:'UNKNOWN_COMMERCIAL_OFFER'};
 if(subscription.commercialOfferVersion&&barber.stripeSubscriptionId!==subscription.stripeSubscriptionId)return {status:'incomplete',commercialReady:false,authority:'MISSING_OR_UNBOUND'};
 if(subscription.reconciliationRequired)return {status:'incomplete',commercialReady:false,authority:'RECONCILIATION_REQUIRED'};
 if(isCommercialOfferVersion(subscription.commercialOfferVersion)&&!subscription.commercialPaidPeriodVerified)return {status:'incomplete',commercialReady:false,authority:'PAID_INVOICE_PENDING'};
 if(isCommercialOfferVersion(subscription.commercialOfferVersion)&&+new Date(subscription.currentPeriodEndsAt)<=+now)return {status:'expired',commercialReady:false,authority:'EXPIRED_SERVICE_PERIOD'};
 const status=subscription.status;
 if(status==='trialing'&&(!subscription.gracePeriodEndsAt||+new Date(subscription.gracePeriodEndsAt)<=+now))return {status:'expired',commercialReady:false,authority:'EXPIRED_TRIAL'};
 return {status,commercialReady:['trialing','active'].includes(status)||status==='past_due'&&+new Date(subscription.gracePeriodEndsAt)>+now,authority:String(subscription.stripeSubscriptionId||'').startsWith('trial_')?'LOCAL_TRIAL_ONLY':'PERSISTED_SUBSCRIPTION'};
}
export async function ownerSubscription(Subscription,barber){
 return Subscription.findOne({barber:barber._id,...(barber.stripeSubscriptionId?{stripeSubscriptionId:barber.stripeSubscriptionId}:{})}).sort({createdAt:-1}).lean();
}
