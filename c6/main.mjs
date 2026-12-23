import {isProviderDatabase,signupDatabase,checkSignupScope} from './services/hostedSignupScope.js';
import {hostedHealth} from './services/hostedHealth.js';
import express from 'express';
import mongoose from 'mongoose';
import Stripe from 'stripe';
import {createHash} from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { mountBooking } from './booking.mjs';
import { mountCommercialBilling } from './services/billing/commercialStartup.js';
import { assertStripeTestSecret } from './services/billing/StripeSandboxPreflight.js';
import { provisionCommercial } from './services/billing/CommercialRepository.js';
import { admissionModel } from './models/BookingPhaseAdmission.js';
import { createOwnerOnboardingHandlers } from './services/ownerOnboardingStatus.js';
import { protect } from './middleware/authMiddleware.js';
import { journeyDashboard } from './services/dashboard/JourneyCompletion.js';
import { mountOwnerDeviceRegistration } from './services/messaging/ownerDeviceRegistration.js';
import Barber from './models/Barber.js';
import Assignment from './models/PhoneNumberAssignment.js';
import { billingLedger } from './services/billing/BillingCommand.js';
import Subscription from './models/Subscription.js';

function required(key) {
  if (!process.env[key]) throw new Error('Missing configuration: ' + key);
  return process.env[key];
}
async function start() {
 const uri=required('C6_MONGO_URI');
 const database=new URL(uri).pathname.slice(1);
 if (database!=='glo_render_c6_stage' && !isProviderDatabase(database)) throw Error('C6_DATABASE_REQUIRED');
 const jwt=required('C6_JWT_SECRET'),cursorKey=required('C6_CURSOR_KEY');
 if (jwt.length<32 || cursorKey.length<32) throw Error('C6_SIGNING_KEY_REQUIRED');
 process.env.JWT_SECRET=jwt;
 process.env.GLO_JOURNEY_V1_ENABLED='true';
 process.env.ENABLE_NEW_INDIVIDUAL_ONBOARDING='true';
 const key=required('C6_STRIPE_SECRET_KEY');
 assertStripeTestSecret(key);
 const stripe=new Stripe(key,{apiVersion:'2023-10-16',maxNetworkRetries:0,timeout:8000,
   ...(database==='glo_render_c6_stage'?{httpClient:{getClientName:()=>'disabled',
     makeRequest:async()=>{throw Error('STAGING_PROVIDER_DISABLED');}}}:{})});
 const prices=JSON.parse(required('C6_STRIPE_PRICES'));
 const revision=(await readFile(new URL('./REVISION',import.meta.url),'utf8')).trim();
 await mongoose.connect(uri,{autoIndex:false,autoCreate:false,maxPoolSize:8,serverSelectionTimeoutMS:5000});
 const connection=mongoose.connection,db=connection.db;
 const profile=process.env.C6_PROVIDER_PROFILE ? JSON.parse(process.env.C6_PROVIDER_PROFILE) : null;
 await checkSignupScope(db,profile,process.env);
 const hello=await db.admin().command({hello:1});
 if (!hello.setName && hello.msg!=='isdbgrid') throw Error('REPLICA_SET_REQUIRED');
 if(isProviderDatabase(database)) (await import('./services/phone/protectedLines.js')).protectedLines();
 const app=express(), Admission=admissionModel(connection);
 app.disable('x-powered-by');
 if(database===signupDatabase){
   const screenReads=[
    [/^\/api\/onboarding\/status$/,'onboarding'],
    [/^\/api\/booking\/v1\/businesses\/[a-f0-9]{24}\/(context|dashboard|calendars\/range)$/,'booking'],
    [/^\/api\/calendar\/businesses\/[a-f0-9]{24}\/connections$/,'googleConnections'],
    [/^\/api\/phone\/setup$/,'phoneSetup'],
    [/^\/api\/billing\/subscription\/lifecycle$/,'plan']
   ];
   app.use((req,res,next)=>{
    if(req.method==='GET'){
     for(const [pattern,label] of screenReads){
      const match=pattern.exec(req.path);
      if(!match)continue;
      const start=performance.now();
      res.once('finish',()=>console.info(JSON.stringify({operation:'C6_SCREEN_READ',screen:match[1]||label,
       http:res.statusCode,durationMs:Math.round(performance.now()-start)})));
      break;
     }
    }
    next();
   });
   app.use('/api/auth',(req,res,next)=>{
     if(req.method==='POST' && /^\/(?:register\/?$|providers\/)/i.test(req.path) &&
       createHash('sha256').update(req.get('x-glo-signup-invite')||'').digest('hex')!==process.env.C6_SIGNUP_INVITE_SHA256)
       return res.status(403).json({code:'SIGNUP_INVITE_REQUIRED'});
     next();
   });
 }
 for (const model of [Barber,Assignment,Subscription,Admission,billingLedger(connection)]) {
   await model.createCollection();
   await model.createIndexes();
 }
 await provisionCommercial(db);
 if(isProviderDatabase(database) && !profile) throw Error('CUSTOMER_PROFILE_REQUIRED');
 let providers;
 if (profile) {
   if (!isProviderDatabase(database) || process.env.C6_WORKER_OWNER!=='render') throw Error('HOSTED_OWNERSHIP_REQUIRED');
   const {inspectStripeSandbox}=await import('./services/billing/StripeSandboxPreflight.js');
   if ((await stripe.accounts.retrieve()).id!==profile.stripeAccountId) throw Error('STRIPE_ACCOUNT_MISMATCH');
   const catalogue=await inspectStripeSandbox({secretKey:key,makeProvider:()=>stripe,publishableKey:profile.publishableKey,prices});
   if (!catalogue.publishableTestKeyConfigured || catalogue.offerChecks.some(o=>!o.configuredTestPriceMatches)) throw Error('PRICE_SCOPE_MISMATCH');
   const {prepareProviders}=await import('./providers.mjs');
   providers=await prepareProviders(app,profile,{connection,Barber,Assignment,Subscription,stripe,revision,jwtSecret:jwt,protect});
 }
 const {hostedClaim}=await import('./scripts/lib/hostedCheckout.mjs');
 const commercial=await mountCommercialBilling(app,{connection,Barber,Assignment,authenticate:protect,
   provider:stripe,prices,identity:async owner=>createHash('sha256').update('glo-device-journey-c6:'+owner._id).digest('hex'),checkoutClaim:(id,session)=>hostedClaim(db,app.locals,id,session),phoneOperational:async (owner,assignment)=>owner.numberStrategy==="forward_existing" ? Boolean(await app.locals.forwardingInventory?.assignmentOperational(owner,assignment)) : Boolean(await app.locals.forwardingCredentials?.(owner)),testOnly:true,env:{GLO_COMMERCIAL_LIFECYCLE_ENABLED:'true',
   GLO_COMMERCIAL_NEW_SALES_ENABLED:providers?'true':'false',GLO_COMMERCIAL_TAX_REVIEWED:profile?.taxReviewed===true?'true':'false',GLO_COMMERCIAL_PROVIDER_EXECUTION_ENABLED:'true',
   GLO_JOURNEY_V1_ENABLED:'true',GLO_COMMERCIAL_MAX_CALL_SECONDS:'120',
   GLO_COMMERCIAL_SWEEP_ON_BOOT:'true',GLO_COMMERCIAL_WORKERS_ENABLED:process.env.C6_BILLING_WORKER==='enabled'?'true':'false'}});
 if (!commercial.enabled) throw Error(commercial.reasonCode);
 if(providers) await providers.mountVoice(commercial);
 const handlers=createOwnerOnboardingHandlers({Barber,Assignment,Subscription,env:process.env});
 const {stripeSandboxAcceptanceWebhook}=await import('./routes/stripeSandboxAcceptanceWebhook.js');
 app.use('/api/stripe/test-webhook',stripeSandboxAcceptanceWebhook({secretKey:key,signingSecret:required('C6_STRIPE_WEBHOOK_SECRET'),webhooks:stripe.webhooks,service:commercial.service,usage:commercial.usage,
  reportVerified:database===signupDatabase?(event,http)=>console.info(JSON.stringify({operation:'C6_SIGNED_SANDBOX_DELIVERY',eventRef:createHash('sha256').update(String(event.id)).digest('hex').slice(0,20),http})):undefined,
  fixtureAllows:async event=>{const o=event.data.object;if(typeof o.customer!=='string')return false;
   const a=await db.collection('billingcommercialaccounts').findOne({stripeCustomerId:o.customer});
   if(!a && database===signupDatabase){
    // Subscription creation is possible only after this flow persists the Stripe customer.
    // Keep an early event for a known local owner retryable while its binding settles.
    const owner=o.metadata?.barberId??o.subscription_details?.metadata?.barberId;
    if(!mongoose.isObjectIdOrHexString(owner)||!await Barber.exists({_id:owner}))return 'OTHER_SANDBOX_OWNER';
   }
   if(event.type==='payment_intent.succeeded'||event.type==='charge.refunded'){
    if(!a||a.businessId!==o.metadata?.barberId||!/^([a-f0-9]{64})$/.test(o.metadata?.purchaseKey||''))return false;
    return Boolean(await db.collection('billingusageevents').findOne({_id:'packorder:'+o.metadata.purchaseKey,businessId:a.businessId,kind:'PACK_ORDER'}));
   }
   return !!a&&!!await Barber.exists({_id:a.businessId,productType:'individual'})&&
    (a.stripeSubscriptionId===(event.type.startsWith('invoice.')?o.subscription:o.id)||!a.stripeSubscriptionId&&a.status==='ACTIVATION_PENDING');}}));
 app.use(express.json({limit:'32kb'}));
 const {default:authRoutes}=await import('./routes/authRoutes.js');
 app.use('/api/auth',(q,r,n)=>{
  if(!['/login','/register'].includes(q.path)||q.method!=='POST')return r.sendStatus(404);
  if(q.path==='/register'&&q.body?.entryMode!==undefined&&q.body.entryMode!=='owner')return r.status(400).json({code:'OWNER_ACCOUNT_REQUIRED'});
  return authRoutes(q,r,n);
 });
 const {createOwnerProductSelection}=await import('./services/OwnerProductSelection.js');
 app.put('/api/onboarding/product',protect,(q,r,n)=>q.body?.productType==='individual'?n():r.sendStatus(400),
  createOwnerProductSelection({Barber,Subscription,env:process.env}));
 const {c6OwnerBootstrap}=await import('./scripts/lib/c6OwnerBootstrap.mjs');
 app.get('/api/onboarding/status',protect,c6OwnerBootstrap({Barber,Admission,resume:handlers.resume}));
 const premium=await import('./controllers/premiumIndividualOnboardingController.js');
 app.get('/api/phone/setup/premium-individual',protect,premium.getPremiumIndividualOnboarding);
 for(const [path,fn] of Object.entries({profile:premium.savePremiumProfile,services:premium.replacePremiumServiceCatalog,schedule:premium.savePremiumSchedule,receptionist:premium.savePremiumReceptionist}))
  app.put('/api/phone/setup/premium-individual/'+path,protect,fn);

 if(providers) await providers.mount(commercial,handlers);
 const { mountCalendarSkip } = await import('./services/journeyCalendarProgress.js');
 mountCalendarSkip(app,{protect,Barber,commercial});
 const { personalCallRules } = await import('./services/phone/PersonalCallRules.js');
 const rules=personalCallRules(db);
 app.route('/api/phone/personal-calls').get(protect,rules).put(protect,rules);
 const { getPhoneSetup,savePhoneCarrier }=await import('./controllers/phoneSetupController.js');
 app.get('/api/phone/setup',protect,getPhoneSetup);
 app.put('/api/phone/forwarding/carrier',protect,savePhoneCarrier);
 app.get('/api/onboarding/completion',protect,handlers.completion);
 const appointments=mountBooking(app,cursorKey);
 app.get('/api/booking/v1/businesses/:businessId/dashboard',protect,journeyDashboard({Barber,workspace:appointments}));
 await mountOwnerDeviceRegistration(app,{Barber,protect});
 app.get('/api',(_req,res)=>res.json({revision}));
 app.get('/health/ready',async(_req,res)=>{
   const health=await hostedHealth({db,production:database==='glo_device_journey_c6',signup:database===signupDatabase,revision,billing:commercial.workerState});
   res.set('Cache-Control','no-store').status(health.ready?200:503).json(health);
 });
 if(process.env.C6_PREVIEW_DRIVER_ENABLED==='true'){
   if(database!=='glo_render_c6_stage' || profile)throw Error('PREVIEW_DATABASE_REQUIRED');
   const {mountSyntheticCalls}=await import('../tests/preview/calls.mjs');
   await mountSyntheticCalls(app,connection);
 }
 const server=app.listen(0,'127.0.0.1',()=>process.send?.({port:server.address().port}));
 let stopping=false;
 async function stop(){
   if(stopping)return;
   stopping=true;
   try {
     await Promise.all([new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve())),
       commercial.stopWorkers(),providers?.close()]);
     await providers?.closeDirectory();
     await mongoose.disconnect();
     if(process.connected)await new Promise((resolve,reject)=>process.send({type:'C6_DRAINED'},err=>err?reject(err):resolve()));
     process.exit(0);
   } catch {process.exit(1);}
 }
 process.on('message',message=>{if(message?.type==='C6_DRAIN')void stop();});
 process.once('disconnect',stop);process.on('SIGTERM',stop);
}
start().catch(error=>{console.error('C6_START_FAILED',error.code||error.name);process.exit(1);});
