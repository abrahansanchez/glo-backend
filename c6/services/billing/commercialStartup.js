import {forwardingProvidersAvailable} from '../phone/JourneyForwarding.js';
import {subscriptionOffers} from './SubscriptionOffer.js';
import {reconcileJourneyRelease} from '../phone/JourneyNumberRelease.js';
import {reconcileCommercial} from './CommercialReconciliation.js';
import {drainCommercialNotices} from './CommercialNotices.js';
import {commercialDatabase,CommercialRepository,verifyCommercialPrerequisites} from './CommercialRepository.js';
import {CommercialService} from './CommercialService.js';
import {CommercialUsage} from './CommercialUsage.js';
import {commercialStripe} from './CommercialStripe.js';
import {commercialError as fail} from './CommercialPolicy.js';
import {billingCommand,billingLedger} from './BillingCommand.js';
import {createBusinessCanary} from '../booking/BusinessCanary.js';
import {deriveSetupReadiness,hasBookableCatalogueFacts} from '../onboardingReadinessService.js';
import {commercialBillingRoutes} from '../../routes/commercialBillingRoutes.js';
import {AnsweringControl,answeringEnvironment} from '../phone/AnsweringControl.js';
import {answeringControlRoutes} from '../../routes/answeringControlRoutes.js';
import {pilotOfferCatalog} from './PilotEnrollment.js';
import {reportPilotForwardingOff} from '../security/PilotExitReadiness.js';
export async function mountCommercialBilling(app,{env=process.env,connection,Barber,Assignment,authenticate,provider,prices,identity,email,stopCalls,phoneOperational,now=()=>new Date(),admissionNow=now,testOnly=false,checkoutClaim,pilot,recoveryUrl,numberReleaseTransport,journeyCarrierEligibility,journeyLineVerification}={}){
 if(env.GLO_COMMERCIAL_LIFECYCLE_ENABLED!=='true')return {enabled:false,reasonCode:'NOT_ENABLED'};
 // No credential/provider construction in startup. Production needs a reviewed composition.
 if(!connection||!Barber||!Assignment||!authenticate||!provider||!prices||env.GLO_COMMERCIAL_PROVIDER_EXECUTION_ENABLED!=='true'&&!(testOnly&&provider.syntheticOnly===true)&&pilot?.effects!==false)return {enabled:false,reasonCode:'CONFIGURATION_REQUIRED'};
 if(!testOnly&&typeof phoneOperational!=='function')return {enabled:false,reasonCode:'COMMERCIAL_PHONE_ADMISSION_REQUIRED'};
 if(!testOnly&&typeof stopCalls!=='function')return {enabled:false,reasonCode:'PHONE_STOP_TRANSPORT_REQUIRED'};
 if(!testOnly&&typeof email?.send!=='function')return {enabled:false,reasonCode:'EMAIL_TRANSPORT_REQUIRED'};
 const db=commercialDatabase(connection.db,pilot?.authorityDb);
 await verifyCommercialPrerequisites(db,{startup:!!pilot});
 const repository=new CommercialRepository({db,appDb:connection.db,client:connection.getClient(),shared:!!pilot?.authorityDb}),canary=createBusinessCanary({connection,now:admissionNow});
 const authorize=async id=>{if(pilot&&id!==pilot.businessId)throw fail('OWNER_ACCOUNT_REQUIRED');const b=await Barber.findById(id).lean();if(!b||b.staffOnlyAccount||pilot&&(b.productType!=='individual'||b.accountDeletedAt))throw fail('OWNER_ACCOUNT_REQUIRED');return b;};
 const trustedIdentity=identity|| (async b=>{const row=await db.collection('billingbusinessidentities').findOne({_id:String(b._id),verified:true,expiresAt:{$gt:now()}});return row?.identityHash;});
 const service=new CommercialService({offerEnvironment:env,repository,authorize,pilotStopTracking:!!pilot,identity:trustedIdentity,reservationSweepOwnBusiness:!!pilot||testOnly&&provider.syntheticOnly===true,enabled:true,salesEnabled:env.GLO_COMMERCIAL_NEW_SALES_ENABLED==='true'&&pilot?.effects!==false,now,stopCalls,admit:b=>canary.assert(String(b._id),'BOOKING'),payment:commercialStripe({provider,prices,taxReviewed:env.GLO_COMMERCIAL_TAX_REVIEWED==='true',now}),command:(b,key,scope,facts,execute)=>billingCommand({Model:billingLedger(connection),barberId:b._id,key,scope,facts,execute}),phoneState:async b=>{const assignment=await Assignment.findOne({barberId:b._id,role:'inbound_routing'}).lean();const view=app.locals.guidedForwardingView?await app.locals.guidedForwardingView(db,b,assignment):b;const r=deriveSetupReadiness(view,{env,assignment,now:now()});const calendars=b.productType==='shop'?await db.collection('staffcalendars').find({businessId:b._id,active:true}).limit(6).toArray():[];const shopReady=b.productType!=='shop'||calendars.length>0&&calendars.length<=5&&calendars.some(c=>c.services?.some(s=>b.services?.some(v=>String(v._id)===s.serviceId&&v.enabled!==false&&v.bookable!==false)&&Number.isInteger(s.durationMinutes)&&s.durationMinutes>0&&typeof s.price==='number'&&s.price>=0));const routed=typeof phoneOperational==='function'?await phoneOperational(b,assignment):testOnly;return {businessComplete:r.business.complete&&hasBookableCatalogueFacts(b)&&shopReady&&(!!pilot||routed),assignedAuthorized:(!pilot||routed)&&!r.phone.strategyConflict&&r.phone.assigned&&assignment?.status==='assigned'&&String(assignment.barberId)===String(b._id)&&assignment.providerSid===b.inboundRoutingSid,strategy:r.phone.strategy,forwardingSetupReady:r.phone.forwarding?.setupRequirementSatisfied===true,forwardingVerified:r.phone.forwarding?.independentlyVerified===true};}});
 if(env.GLO_JOURNEY_V1_ENABLED==='true'){
  if(journeyCarrierEligibility)app.locals.journeyCarrierEligibility=journeyCarrierEligibility;
  if(journeyLineVerification)app.locals.journeyLineVerification=journeyLineVerification;
 }
 service.checkoutClaim=checkoutClaim;
 service.forwardingProvidersAvailable=()=>forwardingProvidersAvailable(app.locals);
 const usage=new CommercialUsage({repository,now,usable:a=>service.usable(a),maxCallSeconds:Number(env.GLO_COMMERCIAL_MAX_CALL_SECONDS)});
 service.maxCallSeconds=usage.maxCallSeconds;
 if(pilot?.sales){
  service.sharedLaunchLedgerId=pilot.ledgerId;
  await service.payment.verifyPrices('individual',{launch:true});
 }
 const scopedAuth=pilot?(req,res,next)=>authenticate(req,res,()=>String(req.user?._id)===pilot.businessId&&req.user.productType==='individual'&&!req.user.staffOnlyAccount?next():res.status(403).json({code:'OWNER_ACCOUNT_REQUIRED'})):authenticate;
 const answering=new AnsweringControl({commercial:service,Barber,environment:answeringEnvironment({db,env,app})});service.answering=answering;app.locals.answeringControl=answering;app.use('/api/phone/answering',answeringControlRoutes({service:answering,authenticate:scopedAuth}));
 const offers=pilot?async (id,contract)=>pilotOfferCatalog({env,contract,state:await service.enrollmentState(id)}):
  env.GLO_JOURNEY_V1_ENABLED==='true'?async(id,contract)=>{
   const owner=await service.owner(id,false),account=await repository.account(id);
   const catalog=subscriptionOffers(env,{contract,individualVersion:owner.productType==='individual'?account?.terms?.version:undefined});
   if(contract==='mobile-billing-v2' && owner.productType==='individual' && service.checkoutClaim){
    const offer=catalog.offers.find(o=>o.product==='individual');
    const eligible=!account||['PREACTIVATION','PREACTIVATION_PAUSED','PREACTIVATION_EXPIRED'].includes(account.status);
    if(eligible){
     const claim=await service.checkoutEligibility(owner);
     if(claim){
      const reason=claim.reasonCode;
      const available=!reason;
      offer.availability=available?'AVAILABLE':'CONFIGURATION_REQUIRED';
      offer.reasonCode=reason;
      offer.executionMode='STRIPE_SANDBOX';
      offer.approval={...offer.approval,executionAuthorized:available,...(available?{pendingFields:[]}:{})};
      offer.actions={checkout:available,startTrial:false,savePaymentMethod:available&&!!account&&account.status!=='PREACTIVATION_EXPIRED'};
     }
    }
   }
   return catalog;
  }:undefined;
 const reportForwardingOff=pilot?(businessId,expectedRevision)=>reportPilotForwardingOff({repository,Barber,Assignment,businessId,expectedRevision,now}):undefined;
 app.use('/api/billing',commercialBillingRoutes({service,usage,authenticate:scopedAuth,offers,reportForwardingOff,recoveryUrl:pilot?.recoveryUrl??recoveryUrl}));
 const workerState={enabled:env.GLO_COMMERCIAL_WORKERS_ENABLED==='true'&&pilot?.effects!==false,lastSuccessAt:null,lastError:null,pendingReconciliation:false};
 let inflight,stopped=false;
 const reconcile=options=>reconcileCommercial({service,provider,...options,...(pilot?{businessId:pilot.businessId,readOnlyRenewalReconciliation:true,enabled:pilot.effects&&workerState.enabled&&options?.enabled===true}:{})});
 const tick=()=>{
  if(!workerState.enabled||stopped)return;
  if(inflight)return inflight;
  inflight=(async()=>{
   try{
    const report=await reconcile({enabled:true,limit:pilot?1:20});
    if(env.GLO_JOURNEY_V1_ENABLED==='true'&&numberReleaseTransport){
     const due=await connection.db.collection('journeynumberreleases').find({
      ...(pilot?{businessId:pilot.businessId}:{}),status:{$in:['SCHEDULED','RELEASE_PENDING']},releaseAt:{$lte:now()}
     }).sort({checkedAt:1,releaseAt:1}).limit(20).toArray();
     for(const row of due)await reconcileJourneyRelease(connection.db,row._id,numberReleaseTransport,now());
    }
    await drainCommercialNotices({db,email,enabled:!stopped&&(!pilot||pilot.emailEnabled),limit:pilot?1:20,now,businessId:pilot?.businessId});
    workerState.lastSuccessAt=now();
    workerState.pendingReconciliation=Boolean(report.unknown);
    workerState.lastError=null;
   }catch(error){workerState.lastError='COMMERCIAL_WORKER_UNAVAILABLE';console.error(workerState.lastError,error.name,error.code ?? error.reasonCode ?? 'UNKNOWN');}
   finally{inflight=null;}
  })();return inflight;
 };
 const timer=workerState.enabled?setInterval(tick,60000):null;timer?.unref();
 if(timer&&(pilot||env.GLO_COMMERCIAL_SWEEP_ON_BOOT==='true'))void tick();
 const runtime={service,usage,reconcile,workerState,stopWorkers:async()=>{stopped=true;clearInterval(timer);await inflight;}};
 app.locals.commercialBilling=runtime;
 return {enabled:true,...runtime,scope:testOnly?'OFFLINE_TEST_ONLY':pilot?'INDEPENDENT_PILOT':'EXPLICITLY_CONFIGURED'};
}

export async function mountCommercialStartup(app,{env=process.env,dependencies={},pilot}={}){
 if(env.GLO_COMMERCIAL_LIFECYCLE_ENABLED!=='true'||env.GLO_COMMERCIAL_PROVIDER_EXECUTION_ENABLED!=='true'&&pilot?.effects!==false)return {enabled:false,reasonCode:'NOT_ENABLED'};
 if(typeof dependencies.email?.send!=='function')return {enabled:false,reasonCode:'EMAIL_TRANSPORT_REQUIRED'};
 try{
 const [{default:Barber},{default:Assignment},{protect},{stripe}]=await Promise.all([import('../../models/Barber.js'),import('../../models/PhoneNumberAssignment.js'),import('../../middleware/authMiddleware.js'),import('../../utils/stripe.js')]);
 return await mountCommercialBilling(app,{env,connection:Barber.db,Barber,Assignment,authenticate:protect,provider:stripe,prices:{individual:{intro:env.GLO_INDIVIDUAL_INTRO_PRICE_ID,standard:env.GLO_INDIVIDUAL_STANDARD_PRICE_ID},shop:{intro:env.GLO_SHOP_INTRO_PRICE_ID,standard:env.GLO_SHOP_STANDARD_PRICE_ID}},...dependencies,pilot});
 }catch(e){return {enabled:false,reasonCode:['COMMERCIAL_COLLECTION_REQUIRED','COMMERCIAL_INDEX_REQUIRED','UNEXPECTED_COMMERCIAL_TTL'].includes(e?.code)?e.code:'COMMERCIAL_CONFIGURATION_REQUIRED'};}
}
