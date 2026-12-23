import dashboard from './routes/dashboardRoutes.js';
import Barber from './models/Barber.js';
import Subscription from './models/Subscription.js';
import Assignment from './models/PhoneNumberAssignment.js';
import Calendar from './models/StaffCalendar.js';
import Membership from './models/StaffMembership.js';
import Appointment from './models/Appointment.js';
import Proposal from './models/StaffBookingProposal.js';
import {AppointmentWorkspace} from './services/booking/staff/AppointmentWorkspace.js';
import {StaffService} from './services/booking/staff/StaffService.js';
import {WorkspaceService} from './services/booking/staff/WorkspaceService.js';
import {bookingFoundationRoutes} from './routes/bookingFoundationRoutes.js';
import {shopEntitlement} from './services/booking/staff/ShopPolicy.js';
import {effectiveOwnerSubscription,ownerSubscription} from './services/billing/SubscriptionOffer.js';
import {workspaceRoutes} from './routes/workspaceRoutes.js';
import {journeyDashboard} from './services/dashboard/JourneyCompletion.js';
import {protect} from './middleware/authMiddleware.js';
export function mountBooking(app, cursorKey){
 const env=process.env, operationalNow=()=>new Date();
 const commercialNow=app.locals?.commercialBilling?.service?.now||(()=>new Date());
 const staff=new StaffService({now:operationalNow,clockDomain:'operational-wall-v1',BarberModel:Barber,CalendarModel:Calendar,MembershipModel:Membership,AppointmentModel:Appointment,ProposalModel:Proposal,invitationsRequired:true});
 staff.externalFreshness=app.locals?.googleCalendar?.freshness;
 const billing=async (id,business,latestSubscription)=>{
  const b=business??await Barber.findById(id).lean();
  if(!b)return false;
  const commercial=app.locals?.commercialBilling?.service;
  if(commercial&&await commercial.repository.account(String(id))&&!await commercial.hasServiceAccess(String(id)))return false;
  const sub=latestSubscription!==undefined&&(!latestSubscription||!b.stripeSubscriptionId||latestSubscription.stripeSubscriptionId===b.stripeSubscriptionId)
   ?latestSubscription:await ownerSubscription(Subscription,b);
  return b.productType==='shop'?shopEntitlement(b,sub,env,commercialNow()):effectiveOwnerSubscription(b,sub,commercialNow()).commercialReady;
 };
 const workspace=new WorkspaceService({staff,Subscription,Assignment,env,now:commercialNow,entitlement:(b,sub)=>billing(String(b._id),b,sub)});
 const appointments=new AppointmentWorkspace({staff,cursorKey:cursorKey,features:{googleCalendar:app.locals?.googleCalendar?.enabled===true&&app.locals?.googleCalendar?.dispatchEnabled===true}});
 const calendarRouter=bookingFoundationRoutes({service:staff,workspace:appointments,authenticate:protect,billing});
 // Reuse the actual authorized booking route/service composition; providers and workers remain absent.
 app.use('/api/booking/v1',(req,res,next)=>{
  const read=req.method==='GET'&&/^\/businesses\/[a-f0-9]{24}\/(?:context|calendars(?:\/range|\/(?:OWNER|[a-f0-9]{24})\/retirement-impact)?|appointments\/[a-f0-9]{24})$/.test(req.path);
  const write=req.method==='POST'&&/^\/businesses\/[a-f0-9]{24}\/(?:calendars(?:\/owner\/reconcile)?|memberships|availability|appointments\/(?:prepare|commit)|appointments\/[a-f0-9]{24}\/actions\/prepare|actions\/commit)$/.test(req.path)||req.method==='PUT'&&/^\/businesses\/[a-f0-9]{24}\/calendars\/(?:OWNER|[a-f0-9]{24})$/.test(req.path);
  return read||write?calendarRouter(req,res,next):next();
 });
 app.get('/api/booking/v1/businesses/:businessId/dashboard',protect,journeyDashboard({Barber,workspace:appointments}));
 app.use('/api/booking/v1',workspaceRoutes({workspace,authenticate:protect,invitationState:'DISABLED'}));
 // Account-scoped transcript reads retain the established subscription/auth/retention chain.
 app.use('/api/dashboard',(req,res,next)=>req.method==='GET'&&/^\/transcripts(?:\/[^/]+)?$/.test(req.path)?dashboard(req,res,next):next());
 return appointments;
}
