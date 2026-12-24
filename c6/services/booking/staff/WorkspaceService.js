import moment from 'moment-timezone';
import {persistedConfigurationCompletion,applyPremiumProfile,replacePremiumServices,applyPremiumSchedule,applyPremiumReceptionist} from '../../premiumIndividualOnboardingService.js';
import {deriveSetupReadiness} from '../../onboardingReadinessService.js';
import {shopConfiguration,shopEntitlement} from './ShopPolicy.js';
const fail=code=>Object.assign(Error(code),{reasonCode:code});
// Return only persisted, PUT-editable settings; no defaults or private document spread.
const editable=(source,keys)=>Object.fromEntries(keys.filter(k=>source?.[k]!==undefined).map(k=>[k,source[k]]));
export class WorkspaceService {
 constructor({staff,Subscription,Assignment,env={},now=()=>new Date(),entitlement}){Object.assign(this,{staff,Subscription,Assignment,env,now,entitlement});}
 async discover(accountId){
  const fields='_id name shopName productType stripeCustomerId stripeSubscriptionId';
  const [account,memberships]=await Promise.all([
   this.staff.BarberModel.findById(accountId).select(fields+' activeWorkspaceId staffOnlyAccount').lean(),
   this.staff.MembershipModel.find({accountId,active:true}).sort({businessId:1}).limit(101).lean()
  ]);
  if(!account)throw fail('FORBIDDEN');
  if(memberships.length>100)throw fail('WORKSPACE_LIMIT');
  const owned=account.staffOnlyAccount===true?[]:[{businessId:String(account._id),role:'owner',calendarIds:null}];const scopes=[...owned,...memberships.filter(m=>String(m.businessId)!==accountId).map(m=>({businessId:String(m.businessId),role:m.role,calendarIds:m.calendarIds.map(String),revision:m.revision}))];
  const items=[];
  for(const scope of scopes){
   const b=scope.role==='owner'?account:await this.staff.BarberModel.findById(scope.businessId).select(fields).lean();
   if(!b)continue;
   if(scope.role!=='owner'&&!await this.staff.MembershipModel.findOne({businessId:scope.businessId,accountId,active:true,revision:scope.revision}).select('_id').lean())continue;
   const [admission,sub]=await Promise.all([
    this.staff.canary.current(scope.businessId),
    this.Subscription.findOne({barber:scope.businessId}).sort({createdAt:-1}).lean()
   ]);
   const entitled=this.entitlement?await this.entitlement(b,sub):b.productType==='shop'?shopEntitlement(b,sub,this.env,this.now()):!!sub&&(['active','trialing'].includes(sub.status)||sub.status==='past_due'&&+new Date(sub.gracePeriodEndsAt)>+this.now());
   items.push({...scope,label:b.shopName||b.name||'Workspace',productType:b.productType||'individual',entitlement:entitled?'READY':'UNAVAILABLE',capabilities:admission?.capabilities||[],accessible:!!admission?.capabilities.includes('BOOKING')&&entitled&&(scope.role==='owner'||scope.calendarIds.length>0)});
  }
  const selected=items.find(w=>w.businessId===String(account.activeWorkspaceId||'')&&w.accessible);return {workspaces:items,selectedBusinessId:selected?.businessId||null,requiresSelection:!selected&&items.some(w=>w.accessible)};
 }
 async select(accountId,businessId){const result=await this.discover(accountId);if(!result.workspaces.some(w=>w.businessId===businessId&&w.accessible))throw fail('FORBIDDEN');await this.staff.scope(accountId,businessId);await this.staff.BarberModel.updateOne({_id:accountId},{$set:{activeWorkspaceId:businessId}});return {selectedBusinessId:businessId};}
 async memberships(accountId,businessId,{after,limit=100}={}){
  await this.staff.canary.assert(businessId,'BOOKING');const scope=await this.staff.scope(accountId,businessId);if(scope.role!=='owner')throw fail('FORBIDDEN');const n=Number(limit);if(!Number.isInteger(n)||n<1||n>100||after&&!/^[a-f0-9]{24}$/.test(after))throw fail('INVALID_ARGUMENTS');
  const rows=await this.staff.MembershipModel.find({businessId,...(after?{_id:{$gt:after}}:{})}).sort({_id:1}).limit(n+1).select('_id accountId role calendarIds active revision callReadAllowed').lean();return {items:rows.slice(0,n),nextAfter:rows.length>n?String(rows[n-1]._id):null};
 }
 async readiness(accountId){
  const b=await this.staff.BarberModel.findById(accountId).lean();if(!b)throw fail('FORBIDDEN');const c=shopConfiguration(this.env),subscription=await this.Subscription.findOne({barber:accountId}).sort({createdAt:-1}).lean(),assignment=await this.Assignment.findOne({barberId:accountId,role:'inbound_routing'}).lean();
  const base=deriveSetupReadiness(b,{env:this.env,assignment,subscription});const rows=await this.staff.CalendarModel.find({businessId:accountId,active:true}).limit(101).lean();if(rows.length>100)throw fail('WORKSPACE_LIMIT');const ids=new Set((b.services||[]).filter(s=>s.enabled!==false&&s.bookable!==false&&typeof s.price==='number'&&s.price>=0&&Number.isInteger(s.durationMinutes)).map(s=>String(s._id)));const calendars=rows.filter(c=>c.services?.some(s=>ids.has(String(s.serviceId))&&Number.isInteger(s.durationMinutes)&&s.durationMinutes>0&&typeof s.price==='number'&&s.price>=0)).length;
  const state=!c.configured?'SHOP_COMMERCIAL_CONFIGURATION_UNAVAILABLE':b.productType!=='shop'?'SHOP_NOT_STARTED':!base.business.complete?'BUSINESS_SETUP_PENDING':!shopEntitlement(b,subscription,this.env,this.now())?(['past_due','canceled'].includes(subscription?.status)?'PAYMENT_FAILED':'PAYMENT_PENDING'):!calendars?'STAFF_SETUP_PENDING':base.clientSetupState;
  return {productType:b.productType||'individual',configurationAvailable:c.configured,revision:b.shopSetupRevision||0,state,nextStep:state,profile:{name:b.shopName||b.name,language:b.preferredLanguage,timeZone:b.availability?.timezone,businessName:b.shopName??b.barberName},services:b.services||[],hours:b.availability?.businessHours||{},schedule:editable(b.availability,['timezone','businessHours','bufferMinutes','defaultServiceDurationMinutes']),receptionist:{...editable(b,['preferredLanguage']),...editable(b.receptionist,['greeting','greetingMode','instructions','liveTransferPreference'])},staffCalendarCount:calendars,billing:{status:subscription?.status||'MISSING',commercialReady:shopEntitlement(b,subscription,this.env,this.now()),trialDays:c.trialDays},phone:base.phone,readiness:{...base.readiness,...persistedConfigurationCompletion(b)},requiredIncomplete:base.business.incomplete};
 }
 async setup(accountId,input){
  const admission=await this.staff.canary.assert(accountId,'BOOKING');if(this.env.GLO_SHOP_ONBOARDING_ENABLED!=='true')throw fail('SHOP_SETUP_DISABLED');
  if(!input||Object.keys(input).sort().join(',')!=='expectedRevision,profile,receptionist,schedule,services'||!Number.isInteger(input.expectedRevision))throw fail('INVALID_ARGUMENTS');
  const b=await this.staff.BarberModel.findById(accountId).lean();if(!b)throw fail('FORBIDDEN');
  const commercial=await this.staff.BarberModel.db?.db?.collection('billingcommercialaccounts').findOne({businessId:String(accountId)});if(commercial&&commercial.product!=='shop')throw fail('PRODUCT_CHANGE_REVIEW_REQUIRED');
  if((b.shopSetupRevision||0)!==input.expectedRevision)throw fail('STALE_REVISION');
  // Existing independent businesses must never silently become shops.
  if(b.productType!=='shop'&&(b.stripeCustomerId||b.stripeSubscriptionId||b.twilioNumber||b.assignedTwilioNumber||b.phoneSetupIntentId||b.services?.length))throw fail('EXISTING_BUSINESS_CONVERSION_REQUIRES_OWNER_ASSISTANCE');
  if(typeof input.schedule?.timezone!=='string'||!moment.tz.zone(input.schedule.timezone))throw fail('TIMEZONE_REQUIRED');
  const copy=structuredClone(b);copy.services=(b.services||[]).map(row=>({...row}));for(const result of [applyPremiumProfile(copy,input.profile,{productType:'shop'}),replacePremiumServices(copy,input.services),applyPremiumSchedule(copy,input.schedule),applyPremiumReceptionist(copy,input.receptionist)])if(!result.ok)throw fail(result.code);
  if(copy.services.some(s=>s.enabled!==false&&s.bookable!==false&&(typeof s.price!=='number'||!Number.isFinite(s.price))))throw fail('MISSING_CATALOGUE_FACTS');
  // Shared catalogue validation preserves explicit IDs and retires omissions; never bind by name.
  if(!moment.tz.zone(copy.availability?.timezone))throw fail('TIMEZONE_REQUIRED');
  const session=await this.staff.BarberModel.db.startSession();try{await session.withTransaction(async()=>{await this.staff.canary.assert(accountId,'BOOKING',{expectedRevision:admission.revision,session,fence:true});const updated=await this.staff.BarberModel.updateOne({_id:accountId,...(input.expectedRevision===0?{$or:[{shopSetupRevision:0},{shopSetupRevision:{$exists:false}}]}:{shopSetupRevision:input.expectedRevision})},{$set:{staffOnlyAccount:false,productType:'shop',shopName:copy.shopName,barberName:copy.barberName,preferredLanguage:copy.preferredLanguage,services:copy.services,availability:copy.availability,receptionist:copy.receptionist,'onboarding.stepMap':copy.onboarding?.stepMap||{},'onboarding.updatedAt':this.now()},$inc:{shopSetupRevision:1,bookingConfigurationFence:1}},{session,runValidators:true});
  if(updated.matchedCount!==1||+new Date(admission.expiresAt)<=+this.now())throw fail('STALE_REVISION');});}finally{await session.endSession();}return this.readiness(accountId);
 }
 async leave(accountId,businessId,expectedRevision){
  if(accountId===businessId||!Number.isInteger(expectedRevision))throw fail('FORBIDDEN');const session=await this.staff.MembershipModel.db.startSession();try{await session.withTransaction(async()=>{const result=await this.staff.MembershipModel.updateOne({businessId,accountId,active:true,revision:expectedRevision},{$set:{active:false,callReadAllowed:false},$inc:{revision:1}},{session});if(result.matchedCount!==1)throw fail('STALE_REVISION');const Invitation=this.staff.MembershipModel.db.collection('staffinvitations');await Invitation.updateMany({businessId,status:'PENDING'},{$set:{status:'REVOKED'},$inc:{revision:1}},{session});});}finally{await session.endSession();}return {status:'LEFT'};
 }
}
