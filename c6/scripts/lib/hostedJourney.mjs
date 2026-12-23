import {mountProductionVoice} from './c6ProductionVoice.mjs';
import {mountGuidedLineCheck} from '../../services/phone/GuidedLineCheck.js';
import {mountCalendarSkip} from '../../services/journeyCalendarProgress.js';

import {calendarModels} from '../../models/ExternalCalendar.js';
import {CalendarService} from '../../services/calendar/CalendarService.js';
import {CalendarSync} from '../../services/calendar/CalendarSync.js';
import {CalendarFreshness} from '../../services/calendar/CalendarFreshness.js';
import {CalendarExport} from '../../services/calendar/CalendarExport.js';
import {registerCalendarFreshness} from '../../services/calendar/CalendarBoundary.js';
import Appointment from '../../models/Appointment.js';
import {createCalendarRouter} from '../../routes/calendarRoutes.js';
import {registrationRoutes} from '../../services/phone/JourneyVoiceRegistration.js';
import {personalCallRules} from '../../services/phone/PersonalCallRules.js';
import {lineVerificationRoutes} from '../../services/phone/JourneyLineVerification.js';
import {createVoiceTokenHandler} from '../../controllers/voiceTokenController.js';
import {mountExitRecoveryPage} from '../../routes/customerExitRoutes.js';

export async function mountHostedJourney(app,{Barber,Assignment,protect,handlers,commercial,express,calendarOptions}) {
 const models=calendarModels(Barber.db);
 for(const model of Object.values(models)){await model.createCollection();await model.createIndexes();}
 const service=new CalendarService({models,Barber,...calendarOptions,accessScope:async(account,business)=>{
   if(account!==business)throw Error('FORBIDDEN');
   return {role:'owner',calendarIds:null};
 }});
 const sync=new CalendarSync({service,models});
 const exporter=new CalendarExport({service,models,Appointment});
 const freshness=new CalendarFreshness({service,sync});
 const unregister=registerCalendarFreshness(Barber.db,freshness);
 app.locals.googleCalendar={service,enabled:true,dispatchEnabled:true,freshness};
 const calendarComponents={sync,exporter,freshness};
 const pathPrefix='/c6';
 mountCalendarSkip(app,{protect,Barber,commercial});
 app.use('/api/calendar',createCalendarRouter({service,...calendarComponents,authenticate:protect,billing:async id=>(await commercial.service.status(id)).commercialReady}));
 // A generic engineering number must never pass a real SIM eligibility check.
 if(app.locals.guidedLineTransport)app.locals.journeyCarrierEligibility={check:app.locals.guidedLineTransport.checkCarrier};
 app.locals.guidedLineRequired=true;
 const guidedWorker=await mountGuidedLineCheck(app,{Barber,Assignment,protect,transport:app.locals.guidedLineTransport});
 app.use('/api/phone',protect,lineVerificationRoutes({Barber,Assignment}));
 const rules=personalCallRules(Barber.db.db);
 app.route('/api/phone/personal-calls').get(protect,rules).put(protect,rules);
 const creds=async user=>await app.locals.forwardingCredentials?.(user)??{};
 const credential=async id=>(await app.locals.forwardingCredentials?.({_id:id}))?.TWILIO_PUSH_CREDENTIAL_SID??null;
 app.locals.journeyVoiceCredential=async id=>{
  const dev=await credential(id);
  return app.locals.productionVoiceSid&&await app.locals.forwardingCredentials?.({_id:id})?
   {$in:[dev,app.locals.productionVoiceSid]}:dev;
 };
 mountProductionVoice(app,{Barber,express,protect});
 app.get('/api/voice/token',protect,createVoiceTokenHandler({incomingOnly:true,credentialsFor:creds}));
 app.use('/api/voice',protect,express.json({limit:'16kb'}),registrationRoutes(()=>Barber.db.db,credential));
 app.get('/api/onboarding/completion',protect,handlers.completion);
 mountExitRecoveryPage(app,{accountAccess:true,pathPrefix});
 let stopping=false,active;
 service.workerState={enabled:true};
 const timer=setInterval(()=>{
  if(stopping||active)return;
  active=(async()=>{
   await sync.reconcile(5,{stopped:()=>stopping});
   if(!stopping)await exporter.tick(5);
  })().catch(()=>console.error('C6_CALENDAR_RECONCILIATION_PENDING')).finally(()=>{active=null;});
 },5000).unref();
 return {async close(){
  stopping=true;
  clearInterval(timer);
  service.workerState.enabled=false;
  await Promise.all([active,guidedWorker?.close()]);
  unregister();
 }};
}
