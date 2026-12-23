import {journeyDashboard} from '../services/dashboard/JourneyCompletion.js';
import express from 'express';
import {protect} from '../middleware/authMiddleware.js';
export function bookingFoundationRoutes({service,billing,workspace,calls,authenticate=protect}) {
  const router=express.Router();router.use((q,r,n)=>{r.set('Cache-Control','no-store');n();});router.use(authenticate);
  router.use('/businesses/:businessId',async(req,res,next)=>{try{
   const [admission,scope]=await Promise.all([service.canary.assert(req.params.businessId,'BOOKING'),service.scope(String(req.user._id),req.params.businessId)]);
   res.locals.bookingScope={...scope,phaseCapabilities:admission.capabilities};
   if(!await billing(req.params.businessId,scope.business)){
 const setupOnly=String(req.user._id)===req.params.businessId&&['GET','POST','PUT'].includes(req.method)&&/^\/calendars(?:\/[a-f0-9]{24})?$/.test(req.path);
 const authority=setupOnly?await req.app?.locals?.commercialBilling?.service.provisioningAuthority(req.params.businessId):null;
 if(authority?.authorized!==true)return res.status(403).json({reasonCode:'BUSINESS_SUBSCRIPTION_REQUIRED'});
 }next();}catch{return res.status(403).json({reasonCode:'FORBIDDEN'});}});
  const run=handler=>async(req,res)=>{try{const data=await handler(req);if(['BOOKED','RESCHEDULED','CANCELED'].includes(data?.status))data.calendarInvalidation={businessId:req.params.businessId,scope:'ALL_BUSINESS_RANGES',resources:['BOOKING_CONTEXT','CALENDAR_RANGE','DASHBOARD_SCHEDULE'],refreshOnReturn:true};res.json({data});}catch(e){const candidate=e.reasonCode||(e.code==='SCHEDULE_CONFLICT'?'SCHEDULE_CONFLICT':e.code==='RECONCILIATION_REQUIRED'?'SETTLEMENT_UNKNOWN':e.code==='INVALID_SLOT'?e.message:undefined);const reasonCode=['INDEPENDENT_OWNER_REQUIRED','OWNER_CALENDAR_REQUIRED','INDEPENDENT_STAFF_CALENDARS_UNSUPPORTED','INDEPENDENT_OWNER_CALENDAR_REQUIRED','OWNER_CALENDAR_RECONCILIATION_REQUIRED','SHOP_PRACTITIONER_REQUIRED','INVALID_CALENDAR_ROLE','CALENDAR_ROLE_IMMUTABLE','OWNER_BOOKABLE_CALENDAR_EXISTS','CALENDAR_HAS_FUTURE_APPOINTMENTS','HISTORICAL_CALENDAR_MIGRATION_REQUIRED','BOOKABLE_BARBER_LIMIT','COMMERCIAL_SCOPE_CHANGED','CANARY_NOT_ADMITTED','SCHEDULE_CONFLICT','SETTLEMENT_UNKNOWN','NOTIFICATIONS_NOT_ALLOWED','MANAGEMENT_NOT_ALLOWED','STAFF_REVISION_CHANGED','TIMEZONE_REQUIRED','INVALID_INTERVAL','NOT_FOUND','NOT_ELIGIBLE','INVALID_RANGE','INVALID_CURSOR','RANGE_SOURCE_LIMIT','STAFF_SELECTION_REQUIRED','MISSING_CATALOGUE_FACTS','AVAILABILITY_UNVERIFIED','CALENDAR_COVERAGE_UNAVAILABLE','CALENDAR_RECONNECT_REQUIRED','INVALID_ARGUMENTS','INVALID_CONTACT_NUMBER','EXPLICIT_CONFIRMATION_REQUIRED','STALE_OR_FOREIGN_PROPOSAL','PROPOSAL_EXPIRED','BUSINESS_REVISION_CHANGED','IDEMPOTENCY_CONFLICT','FORBIDDEN','INVALID_CALENDAR','INVALID_STAFF_SERVICE','INVALID_HOURS','INVALID_TIME_OFF','STALE_REVISION','SERVICE_NOT_QUALIFIED','STAFF_NOT_ELIGIBLE','PAST_OR_INVALID_SLOT','STAFF_ABSENT','BUSINESS_UNAVAILABLE','STAFF_UNAVAILABLE','UNAVAILABLE'].includes(candidate)?candidate:'REQUEST_FAILED';res.status(['FORBIDDEN','CANARY_NOT_ADMITTED'].includes(reasonCode)?403:409).json({reasonCode,...(e.refresh?{refresh:e.refresh}:{}),...(e.availabilityReason?{availabilityReason:e.availabilityReason}:e.code===112&&e.codeName==='WriteConflict'?{availabilityReason:{code:'TRANSACTION_CONTENTION',nextAction:'REFRESH_AND_REVIEW',automaticRetry:false}}:{}),...(reasonCode==='CALENDAR_HAS_FUTURE_APPOINTMENTS'&&e.details?{details:e.details}:{})});}};
  if(calls){
   const read=handler=>async(req,res)=>{try{const data=await handler(req);if(['BOOKED','RESCHEDULED','CANCELED'].includes(data?.status))data.calendarInvalidation={businessId:req.params.businessId,scope:'ALL_BUSINESS_RANGES',resources:['BOOKING_CONTEXT','CALENDAR_RANGE','DASHBOARD_SCHEDULE'],refreshOnReturn:true};res.json({data});}catch(e){const reasonCode=['FORBIDDEN','CANARY_NOT_ADMITTED','NOT_FOUND','INVALID_CALL_ID','INVALID_CURSOR','INVALID_ARGUMENTS'].includes(e.reasonCode)?e.reasonCode:'CALL_READ_UNAVAILABLE';res.status(['FORBIDDEN','CANARY_NOT_ADMITTED'].includes(reasonCode)?403:reasonCode==='NOT_FOUND'?404:reasonCode==='CALL_READ_UNAVAILABLE'?503:400).json({reasonCode,...(e.availabilityReason?{availabilityReason:e.availabilityReason}:e.code===112&&e.codeName==='WriteConflict'?{availabilityReason:{code:'TRANSACTION_CONTENTION',nextAction:'REFRESH_AND_REVIEW',automaticRetry:false}}:{}),...(reasonCode==='CALENDAR_HAS_FUTURE_APPOINTMENTS'&&e.details?{details:e.details}:{})});}};
   router.get('/businesses/:businessId/calls',read(req=>calls.list(String(req.user._id),req.params.businessId,req.query)));
   router.get('/businesses/:businessId/calls/:callId',read(req=>calls.detail(String(req.user._id),req.params.businessId,req.params.callId)));
  }
  router.post('/businesses/:businessId/calendars/owner/reconcile',run(req=>service.reconcileOwnerCalendar(String(req.user._id),req.params.businessId,req.body)));
  router.get('/businesses/:businessId/calendars/:id/retirement-impact',run(req=>service.retirementImpact(String(req.user._id),req.params.businessId,req.params.id)));
  router.post('/businesses/:businessId/appointments/prepare',run(req=>service.prepare(String(req.user._id),req.params.businessId,req.body)));
  router.post('/businesses/:businessId/appointments/commit',run(req=>service.commit(String(req.user._id),req.params.businessId,req.body)));
  router.post('/businesses/:businessId/memberships',run(req=>service.membership(String(req.user._id),req.params.businessId,req.body)));
  router.get('/businesses/:businessId/calendars',run(req=>service.calendars(String(req.user._id),req.params.businessId)));
  router.post('/businesses/:businessId/calendars',run(req=>service.saveCalendar(String(req.user._id),req.params.businessId,req.body)));
  router.put('/businesses/:businessId/calendars/:calendarId',run(req=>service.saveCalendar(String(req.user._id),req.params.businessId,req.body.calendar,req.params.calendarId,req.body.expectedRevision)));
  router.post('/businesses/:businessId/availability',run(req=>service.select({businessId:req.params.businessId,accountId:String(req.user._id),calendarId:req.body.calendarId,serviceId:req.body.serviceId,startAt:req.body.startAt})));
  if(workspace){
   router.get('/businesses/:businessId/dashboard',journeyDashboard({Barber:service.BarberModel,workspace}));
   router.get('/businesses/:businessId/context',run(req=>workspace.context(String(req.user._id),req.params.businessId,req.res.locals.bookingScope)));
   router.get('/businesses/:businessId/calendars/range',run(req=>workspace.range(String(req.user._id),req.params.businessId,req.query,req.res.locals.bookingScope)));
   router.get('/businesses/:businessId/appointments/:id',run(req=>workspace.details(String(req.user._id),req.params.businessId,req.params.id)));
   router.post('/businesses/:businessId/appointments/:id/actions/prepare',run(req=>workspace.prepare(String(req.user._id),req.params.businessId,req.params.id,req.body)));
   router.post('/businesses/:businessId/actions/commit',run(req=>workspace.commit(String(req.user._id),req.params.businessId,req.body)));
  }
  return router;
}
