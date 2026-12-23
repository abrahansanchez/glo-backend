import {availabilityReason,conflictDecision} from '../AvailabilityReason.js';
import {calendarProjection,implicitOwnerCalendar,bookingIdentity} from './CalendarIdentity.js';
import {createBusinessCanary} from '../BusinessCanary.js';
import moment from 'moment-timezone';
import {isSlotAvailable} from '../../../utils/ai/availabilityHelpers.js';
import {externalAvailable} from '../../calendar/CalendarBoundary.js';
import {persistBookingDelegation} from '../management/DelegationService.js';
import { randomUUID,createHash } from 'node:crypto';
import {parsePhoneNumberWithError} from 'libphonenumber-js/max';
import {createAppointmentAtomically} from '../atomicScheduleMutation.js';
import { loadStaffCalendar,resolveStaffSchedule,staffError } from './resolveStaffSchedule.js';
const id=v=>typeof v==='string' && /^[a-f0-9]{24}$/.test(v);
export class StaffService {
  constructor({BarberModel,CalendarModel,MembershipModel,AppointmentModel,ProposalModel,delegation,notifications,canary,invitationsRequired=false,atomicOptions={},clockDomain,now=()=>new Date()}) {this.canary=canary||createBusinessCanary({connection:AppointmentModel?.db,now});Object.assign(this,{BarberModel,CalendarModel,MembershipModel,AppointmentModel,ProposalModel,delegation,notifications,invitationsRequired,atomicOptions,clockDomain,now});}
  async scope(accountId,businessId,write=false) {
    if(!id(String(accountId))||!id(String(businessId))) throw staffError('FORBIDDEN');
    const business=await this.BarberModel.findById(businessId).lean();
    if(!business) throw staffError('FORBIDDEN');
    if(String(accountId)===String(businessId)) return {business,role:'owner',calendarIds:null};
    const member=await this.MembershipModel.findOne({businessId,accountId,active:true}).lean();
    if(!member || (write && member.role!=='manager')) throw staffError('FORBIDDEN');
    return {business,role:member.role,calendarIds:member.calendarIds.map(String),membershipId:member._id,membershipRevision:member.revision,callReadAllowed:member.callReadAllowed===true};
  }
  async calendars(accountId,businessId) {
    await this.canary.assert(String(businessId),'BOOKING');
    const scope=await this.scope(accountId,businessId);
    return this.calendarsForScope(businessId,scope);
  }
  async calendarsForScope(businessId,scope) {
    const rows=await this.CalendarModel.find({businessId,...(scope.calendarIds===null?{}:{_id:{$in:scope.calendarIds}})}).select('label active revision services hours timeOff practitionerRole').sort({_id:1}).limit(100).lean();return [...(scope.business.productType==='individual'&&scope.role==='owner'?[implicitOwnerCalendar(scope.business)]:[]),...rows.map(c=>{const row=calendarProjection(scope.business,c);if(scope.role==='staff')row.capabilities={prepare:false,retire:false,editServices:false,editHours:false,editTimeOff:false};return row;})];
  }
  revision(business) { return createHash('sha256').update(JSON.stringify([business.services,business.availability])).digest('hex'); }
  async appointmentSmsAvailable(businessId) {
    if(!this.notifications)return false;
    try{await this.notifications.assertBusiness(businessId);return true;}
    catch(e){if(['NOTIFICATIONS_NOT_ALLOWED','CANARY_NOT_ADMITTED','NOTIFICATION_INDEX_REQUIRED'].includes(e.reasonCode||e.code||e.message))return false;throw e;}
  }
  async prepare(accountId,businessId,input) {
    await this.canary.assert(String(businessId),'BOOKING');
    const optional=['managementConsent','notificationConsent','reminderConsent','notificationLanguage'];
    if(!input||Object.keys(input).filter(k=>!optional.includes(k)).sort().join(',')!=='calendarId,clientName,contactNumber,serviceId,startAt'||optional.filter(k=>k!=='notificationLanguage').some(k=>input[k]!==undefined&&input[k]!=='AGREED')||input.notificationLanguage!==undefined&&(!['en','es'].includes(input.notificationLanguage)||input.notificationConsent!=='AGREED')||input.managementConsent&&!this.delegation||input.reminderConsent&&!input.notificationConsent||typeof input.clientName!=='string'||!input.clientName.trim()||input.clientName.length>128||/[\x00-\x1f]/.test(input.clientName)||typeof input.contactNumber!=='string'||!/^\+[1-9]\d{7,14}$/.test(input.contactNumber))throw staffError('INVALID_ARGUMENTS');

    let phone;try{phone=parsePhoneNumberWithError(input.contactNumber,{extract:false});}catch{throw staffError('INVALID_CONTACT_NUMBER');}if(!phone.isValid())throw staffError('INVALID_CONTACT_NUMBER');
    const scope=await this.scope(accountId,businessId,true);
    const recordNotifications=input.notificationConsent==='AGREED'&&await this.appointmentSmsAvailable(businessId);
    const selected=await this.select({businessId,accountId,calendarId:input.calendarId,serviceId:input.serviceId,startAt:input.startAt});
    if(input.managementConsent==='AGREED'){await this.canary.assert(businessId,'MANAGEMENT');await this.delegation.ready();}
    const admission=await this.canary.assert(businessId,'BOOKING');
    const facts={membershipRevision:scope.membershipRevision??null,admissionRevision:admission.revision,...selected,...(recordNotifications?{appointmentNotificationsAgreed:true,appointmentRemindersAgreed:input.reminderConsent==='AGREED'&&this.notifications.allowReminders===true,appointmentMessageLanguage:input.notificationLanguage||'en'}:{}),...(input.managementConsent==='AGREED'?{managementDelegationAgreed:true}:{}),startAt:selected.startAt.toISOString(),endAt:selected.endAt.toISOString(),clientName:input.clientName.trim(),contactNumber:phone.number,businessRevision:this.revision(scope.business)};
    const factsHash=createHash('sha256').update(JSON.stringify(facts)).digest('hex');
    const row=await this.ProposalModel.create({_id:randomUUID(),businessId,accountId,facts,factsHash,...(this.clockDomain?{clockDomain:this.clockDomain}:{}),expiresAt:new Date(+this.now()+60000),status:'PREPARED'});
    return {status:'PREPARED',proposalId:row._id,expiresAt:row.expiresAt,summary:facts,requiresExplicitConfirmation:true,...(input.notificationConsent==='AGREED'&&!recordNotifications?{appointmentSmsStatus:'UNAVAILABLE'}:{})};
  }
  async commit(accountId,businessId,input) {
    if(!input||Object.keys(input).sort().join(',')!=='confirmation,proposalId'||input.confirmation!=='AFFIRMATIVE'||typeof input.proposalId!=='string')throw staffError('EXPLICIT_CONFIRMATION_REQUIRED');
    const scope=await this.scope(accountId,businessId,true),proposal=await this.ProposalModel.findOne({_id:input.proposalId,businessId,accountId}).lean();
    if(!proposal||proposal.kind&&proposal.kind!=='CREATE')throw staffError('STALE_OR_FOREIGN_PROPOSAL');
    const key=`staff:${proposal._id}`,lookup=()=>this.AppointmentModel.findOne({barberId:businessId,'bookingCommand.idempotencyKey':key}).lean();
    const existing=await lookup();if(existing){if(existing.bookingCommand.requestHash!==proposal.factsHash)throw staffError('IDEMPOTENCY_CONFLICT');return {status:'BOOKED',appointmentId:String(existing._id),replayed:true};}
    if(this.clockDomain&&proposal.clockDomain!==this.clockDomain||+new Date(proposal.expiresAt)<=+this.now()||proposal.status!=='PREPARED')throw staffError('PROPOSAL_EXPIRED');
    if(createHash('sha256').update(JSON.stringify(proposal.facts)).digest('hex')!==proposal.factsHash||proposal.facts.businessRevision!==this.revision(scope.business))throw staffError('BUSINESS_REVISION_CHANGED');
    const f=proposal.facts;if(f.membershipRevision!==undefined&&f.membershipRevision!==(scope.membershipRevision??null))throw staffError('FORBIDDEN');await this.canary.assert(businessId,'BOOKING',{expectedRevision:f.admissionRevision});
    if(f.managementDelegationAgreed){if(!this.delegation)throw staffError('MANAGEMENT_NOT_ALLOWED');await this.delegation.ready();}
    const recordNotifications=f.appointmentNotificationsAgreed&&await this.appointmentSmsAvailable(businessId);
    await this.refreshExternal(scope.business,f.staffCalendarId,f.startAt,f.endAt);
    try{
      const result=await createAppointmentAtomically({barberId:businessId,...(f.staffCalendarId?{staffCalendarId:f.staffCalendarId,staffServiceId:f.serviceId,staffRevision:f.staffRevision,staffPrice:f.price}:{}),serviceId:f.serviceId,servicePrice:f.price,durationMinutes:f.durationMinutes,clientName:f.clientName,clientPhone:f.contactNumber,service:f.service,startAt:new Date(f.startAt),endAt:new Date(f.endAt),status:'confirmed',source:'manual',notificationsSuppressed:true,...(f.managementDelegationAgreed?{managementDelegated:true}:{}),bookingCommand:{commandId:proposal._id,idempotencyKey:key,requestHash:proposal.factsHash,proposalVersion:1}},
       {...this.atomicOptions,AppointmentModel:this.AppointmentModel,BarberModel:this.BarberModel,StaffCalendarModel:this.CalendarModel,now:this.now,
        beforeCommit:async({clockChecks})=>{const admission=await this.canary.assert(businessId,'BOOKING',{expectedRevision:f.admissionRevision});if(f.managementDelegationAgreed)await this.canary.assert(businessId,'MANAGEMENT',{expectedRevision:f.admissionRevision});clockChecks.push(()=>{if(+new Date(admission.expiresAt)<=+this.now())throw staffError('CANARY_NOT_ADMITTED');});await this.scope(accountId,businessId,true);if(+new Date(proposal.expiresAt)<=+this.now())throw staffError('PROPOSAL_EXPIRED');clockChecks.push(()=>{if(+new Date(proposal.expiresAt)<=+this.now())throw staffError('PROPOSAL_EXPIRED');});},
        beforeCreate:async({session})=>{await this.canary.assert(businessId,'BOOKING',{expectedRevision:f.admissionRevision,session,fence:true});
          const access=await this.scope(accountId,businessId,true);if(f.membershipRevision!==undefined&&f.membershipRevision!==(access.membershipRevision??null))throw staffError('FORBIDDEN');
          if(access.calendarIds!==null){
            const member=await this.MembershipModel.collection.updateOne({_id:access.membershipId,businessId:new (this.BarberModel.base.Types.ObjectId)(businessId),accountId:new (this.BarberModel.base.Types.ObjectId)(accountId),active:true,role:'manager',revision:access.membershipRevision,calendarIds:new (this.BarberModel.base.Types.ObjectId)(f.staffCalendarId)},{$inc:{accessFence:1}},{session});
            if(member.matchedCount!==1)throw staffError('FORBIDDEN');
          }
          const business=await this.BarberModel.findById(businessId).session(session).lean();if(this.revision(business)!==f.businessRevision)throw staffError('BUSINESS_REVISION_CHANGED');
          const fenced=await this.ProposalModel.updateOne({_id:proposal._id,businessId,accountId,status:'PREPARED',expiresAt:{$gt:this.now()}},{$set:{status:'BOOKED'}},{session});if(fenced.matchedCount!==1)throw staffError('PROPOSAL_EXPIRED');
        },
        afterCreate:async({appointment,session})=>{if(f.managementDelegationAgreed)await this.canary.assert(businessId,'MANAGEMENT',{expectedRevision:f.admissionRevision,session,fence:true});if(recordNotifications)await this.notifications.persist({businessId,appointment,phone:f.contactNumber,reminders:f.appointmentRemindersAgreed&&this.notifications.allowReminders===true,messageLanguage:f.appointmentMessageLanguage||'en',issuedBy:`account:${accountId}:${proposal._id}`,session});if(f.managementDelegationAgreed)await persistBookingDelegation({Grant:this.delegation.Grant,key:this.delegation.key,businessId,appointment,phone:f.contactNumber,issuedBy:`account:${accountId}:${proposal._id}`,session});await this.ProposalModel.updateOne({_id:proposal._id},{$set:{appointmentId:appointment._id}},{session});}});
      if(!result.requestHashMatches)throw staffError('IDEMPOTENCY_CONFLICT');return {status:'BOOKED',appointmentId:String(result.appointment._id),replayed:result.replayed,...(f.appointmentNotificationsAgreed&&!recordNotifications?{appointmentSmsStatus:'UNAVAILABLE'}:{})};
    }catch(e){if(e.code==='RECONCILIATION_REQUIRED'){const settled=await lookup();return settled?{status:'BOOKED',appointmentId:String(settled._id),replayed:true}:{status:'UNKNOWN',reasonCode:'SETTLEMENT_UNKNOWN'};}throw e;}
  }
  async membership(accountId,businessId,input) {
    await this.canary.assert(String(businessId),'BOOKING');
    const scope=await this.scope(accountId,businessId,true);
    if(scope.role!=='owner'||!input||Object.keys(input).filter(k=>k!=='callReadAllowed').sort().join(',')!=='accountId,active,calendarIds,role'||input.callReadAllowed!==undefined&&typeof input.callReadAllowed!=='boolean'||!id(input.accountId)||input.accountId===businessId||!['manager','staff'].includes(input.role)||typeof input.active!=='boolean'||!Array.isArray(input.calendarIds)||input.calendarIds.length>100||new Set(input.calendarIds).size!==input.calendarIds.length||input.calendarIds.some(v=>!id(v)))throw staffError('FORBIDDEN');
    if(!await this.BarberModel.findById(input.accountId).select('_id').lean())throw staffError('FORBIDDEN');
    const count=await this.CalendarModel.countDocuments({businessId,_id:{$in:input.calendarIds}});
    if(count!==input.calendarIds.length)throw staffError('FORBIDDEN');
    const previous=await this.MembershipModel.findOne({businessId,accountId:input.accountId}).lean();
    if(this.invitationsRequired&&input.active&&!previous?.active)throw staffError('INVITATION_REQUIRED');
    const session=await this.MembershipModel.db.startSession();let result;
    try{await session.withTransaction(async()=>{
      await this.canary.assert(businessId,'BOOKING',{session,fence:true});
      result=await this.MembershipModel.findOneAndUpdate({businessId,accountId:input.accountId},{$set:{role:input.role,active:input.active,calendarIds:input.calendarIds,callReadAllowed:input.role==='manager'&&input.active&&(input.callReadAllowed??previous?.callReadAllowed)===true},$inc:{revision:1}},{upsert:true,new:true,runValidators:true,session}).select('accountId role active calendarIds revision callReadAllowed').lean();
      // Conservative invalidation: owner scope changes retire all outstanding shop invitations.
      const Invitation=this.MembershipModel.db.collection('staffinvitations');await Invitation.updateMany({businessId,status:'PENDING'},{$set:{status:'REVOKED'},$inc:{revision:1}},{session});
    });return result;}finally{await session.endSession();}
  }
  validateCalendar(value) {
    const keys=['label','active','services','hours','timeOff','practitionerRole'];
    if(!value || Object.keys(value).some(k=>!keys.includes(k)) || typeof value.label!=='string'||!value.label.trim()||value.label.length>128||typeof value.active!=='boolean'||!Array.isArray(value.services)||!value.services.length||value.services.length>100||!value.hours||typeof value.hours!=='object') throw staffError('INVALID_CALENDAR');
    if(value.practitionerRole!==undefined&&!['OWNER','STAFF'].includes(value.practitionerRole))throw staffError('INVALID_CALENDAR_ROLE');
    const seen=new Set();for(const s of value.services) {
      if(Object.keys(s).sort().join(',')!=='durationMinutes,price,serviceId'||typeof s.serviceId!=='string'||seen.has(s.serviceId)||!Number.isInteger(s.durationMinutes)||s.durationMinutes<1||s.durationMinutes>480||!Number.isFinite(s.price)||s.price<0||Math.abs(s.price*100-Math.round(s.price*100))>1e-6) throw staffError('INVALID_STAFF_SERVICE');seen.add(s.serviceId);
    }
    if(Object.keys(value.hours).length!==7) throw staffError('INVALID_HOURS');
    for(const d of ['sun','mon','tue','wed','thu','fri','sat']) {
      const h=value.hours[d];if(!h||typeof h.isClosed!=='boolean'||Object.keys(h).some(k=>!['isClosed','open','close'].includes(k))||!h.isClosed&&(!/^([01]\d|2[0-3]):[0-5]\d$/.test(h.open)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(h.close)||h.open>=h.close)) throw staffError('INVALID_HOURS');
    }
    if(!Array.isArray(value.timeOff)||value.timeOff.length>100||value.timeOff.some(t=>Object.keys(t).sort().join(',')!=='endAt,startAt'||!Number.isFinite(+new Date(t.startAt))||!Number.isFinite(+new Date(t.endAt))||+new Date(t.startAt)>=+new Date(t.endAt))) throw staffError('INVALID_TIME_OFF');
    return value;
  }
  async retirementImpact(accountId,businessId,calendarId){
    const scope=await this.scope(accountId,businessId,true);if(scope.role!=='owner')throw staffError('FORBIDDEN');
    if(calendarId==='OWNER'&&scope.business.productType==='individual')return {calendarId,canRetire:false,reasonCode:'OWNER_CALENDAR_REQUIRED',futureAppointmentsCount:0,nextAction:{type:'EDIT_OWNER_CONFIGURATION',path:'/api/phone/setup/premium-individual'}};
    const row=await this.CalendarModel.findOne({_id:calendarId,businessId}).lean();if(!row)throw staffError('NOT_FOUND');
    const count=await this.AppointmentModel.countDocuments({barberId:businessId,staffCalendarId:calendarId,status:{$in:['confirmed','pending']},startAt:{$gt:this.now()}});
    return {calendarId,futureAppointmentsCount:count,canRetire:count===0,reasonCode:count?'CALENDAR_HAS_FUTURE_APPOINTMENTS':null,nextAction:count?{type:'RESOLVE_FUTURE_APPOINTMENTS',method:'GET',path:'/api/booking/v1/businesses/'+businessId+'/calendars/range'}:null};
  }
  async reconcileOwnerCalendar(accountId,businessId,input){
    await this.canary.assert(String(businessId),'BOOKING');const scope=await this.scope(accountId,businessId,true);
    if(scope.role!=='owner'||scope.business.productType!=='individual')throw staffError('INDEPENDENT_OWNER_REQUIRED');
    if(!input||Object.keys(input).join(',')!=='expectedProduct'||input.expectedProduct!=='individual')throw staffError('INVALID_ARGUMENTS');
    // Established implicit OWNER identity; no practitioner is created/copied and no appointment is moved.
    const changed=await this.BarberModel.collection.updateOne({_id:scope.business._id,productType:'individual',staffSchedulingEnabled:true},{$set:{staffSchedulingEnabled:false},$inc:{bookingConfigurationFence:1}});
    const business=await this.BarberModel.findById(businessId).lean(),rows=await this.calendars(accountId,businessId);
    return {reconciled:true,replayed:changed.modifiedCount===0,createdCalendarRecords:0,changedCalendarRecords:0,movedAppointments:0,occupancyPolicy:'ALL_BUSINESS_APPOINTMENTS_BLOCK_OWNER',ownerCalendarId:'OWNER',calendarIdentity:bookingIdentity(business,rows)};
  }
  async saveCalendar(accountId,businessId,value,calendarId,revision) {
    await this.canary.assert(String(businessId),'BOOKING');const scope=await this.scope(accountId,businessId,true);
    if(scope.business.productType==='individual')throw staffError(calendarId==='OWNER'?'OWNER_CALENDAR_REQUIRED':'INDEPENDENT_STAFF_CALENDARS_UNSUPPORTED');
    if(calendarId==='OWNER')throw staffError('SHOP_PRACTITIONER_REQUIRED');
    this.validateCalendar(value);
    if(!calendarId&&scope.role!=='owner'||calendarId&&(!id(calendarId)||!Number.isInteger(revision)||revision<1||scope.calendarIds!==null&&!scope.calendarIds.includes(calendarId)))throw staffError('FORBIDDEN');
    if(value.services.some(s=>!scope.business.services.some(raw=>String(raw._id)===s.serviceId&&raw.enabled!==false&&raw.bookable!==false)))throw staffError('SERVICE_NOT_QUALIFIED');
    if(value.practitionerRole==='OWNER'&&scope.role!=='owner')throw staffError('FORBIDDEN');
    const session=await this.BarberModel.db.startSession();let result;
    try{await session.withTransaction(async()=>{
      await this.canary.assert(String(businessId),'BOOKING',{session,fence:true});
      const fence=await this.BarberModel.collection.updateOne({_id:scope.business._id},{$inc:{bookingConfigurationFence:1}},{session});if(fence.matchedCount!==1)throw staffError('FORBIDDEN');
      const previous=calendarId?await this.CalendarModel.findOne({_id:calendarId,businessId,revision}).session(session).lean():null;if(calendarId&&!previous)throw staffError('STALE_REVISION');
      const role=value.practitionerRole||previous?.practitionerRole||'STAFF';if(previous&&value.practitionerRole&&role!==(previous.practitionerRole||'STAFF'))throw staffError('CALENDAR_ROLE_IMMUTABLE');
      if(role==='OWNER'&&await this.CalendarModel.findOne({businessId,practitionerRole:'OWNER',...(calendarId?{_id:{$ne:calendarId}}:{})}).session(session).lean())throw staffError('OWNER_BOOKABLE_CALENDAR_EXISTS');
      if(previous?.active&&!value.active){const count=await this.AppointmentModel.countDocuments({barberId:businessId,staffCalendarId:calendarId,status:{$in:['confirmed','pending']},startAt:{$gt:this.now()}}).session(session);if(count)throw Object.assign(staffError('CALENDAR_HAS_FUTURE_APPOINTMENTS'),{details:{futureAppointmentsCount:count,nextAction:'RESOLVE_FUTURE_APPOINTMENTS'}});}
      const commercial=await this.BarberModel.db.db.collection('billingcommercialaccounts').findOne({businessId:String(businessId)},{session});
      if(commercial){const current=await this.BarberModel.db.db.collection('billingcommercialaccounts').findOneAndUpdate({_id:commercial._id},{$inc:{calendarFence:1}},{session,returnDocument:'after'});const count=await this.CalendarModel.countDocuments({businessId,active:true,...(calendarId?{_id:{$ne:calendarId}}:{})}).session(session);if(value.active&&count>=current.terms.seats)throw staffError('BOOKABLE_BARBER_LIMIT');}
      if(!calendarId){await this.BarberModel.collection.updateOne({_id:scope.business._id},{$set:{staffSchedulingEnabled:true}},{session});result=(await this.CalendarModel.create([{businessId,...value,practitionerRole:role}],{session}))[0].toObject();}
      else{result=await this.CalendarModel.findOneAndUpdate({_id:calendarId,businessId,revision},{$set:{...value,practitionerRole:role},$inc:{revision:1}},{new:true,session,runValidators:true}).lean();if(!result)throw staffError('STALE_REVISION');}
    });}finally{await session.endSession();}return calendarProjection(scope.business,result);
  }
  async refreshExternal(business,staffCalendarId,startAt,endAt){if(!this.externalFreshness||business.externalCalendarsRequired!==true)return;const buffer=Math.max(0,Number(business.availability?.bufferMinutes)||0)*60000;return this.externalFreshness.ensure({businessId:String(business._id),staffCalendarId:staffCalendarId?String(staffCalendarId):null,startAt:new Date(+new Date(startAt)-buffer),endAt:new Date(+new Date(endAt)+buffer)});}
  async checkExternal(input,staffCalendarId=null){return externalAvailable({...input,staffCalendarId,AppointmentModel:this.AppointmentModel,now:this.now()});}
  async select({businessId,accountId,calendarId,serviceId,startAt,excludeAppointmentId}) {
    await this.canary.assert(businessId,'BOOKING');const scope=await this.scope(accountId,businessId);
    return this.selectInScope(scope,{businessId,calendarId,serviceId,startAt,excludeAppointmentId});
  }
  async selectPublic({businessId,calendarId,serviceId,startAt,excludeAppointmentId}){
    await this.canary.assert(businessId,'BOOKING');const business=await this.BarberModel.findById(businessId).lean();if(!business||business.staffSchedulingEnabled!==true)throw staffError('STAFF_NOT_ELIGIBLE');
    return this.selectInScope({business,calendarIds:null},{businessId,calendarId,serviceId,startAt,excludeAppointmentId});
  }
  async selectInScope(scope,{businessId,calendarId,serviceId,startAt,excludeAppointmentId}){
    if(calendarId==='OWNER'){
      if(scope.calendarIds!==null)throw staffError('FORBIDDEN');
      if(scope.business.productType==='shop')throw staffError('SHOP_PRACTITIONER_REQUIRED');if(scope.business.productType==='individual'&&scope.business.staffSchedulingEnabled)throw staffError('OWNER_CALENDAR_RECONCILIATION_REQUIRED');if(scope.business.productType!=='individual'&&scope.business.staffSchedulingEnabled)throw staffError('STAFF_SELECTION_REQUIRED');
      const raw=scope.business.services?.find(s=>String(s._id??s.id??`legacy:${createHash('sha256').update(JSON.stringify(s.name)).digest('hex')}`)===serviceId&&s.enabled!==false&&s.bookable!==false);
      if(!raw||!Number.isInteger(raw.durationMinutes)||raw.durationMinutes<1||raw.durationMinutes>480||!(Number.isFinite(raw.price)&&raw.price>=0||raw.price===null&&raw.priceMode==='VARIABLE'))throw staffError('MISSING_CATALOGUE_FACTS');
      const start=new Date(startAt),zone=scope.business.availability?.timezone;
      if(typeof startAt!=='string'||!/(?:Z|[+-]\d{2}:\d{2})$/.test(startAt)||!moment.parseZone(startAt,moment.ISO_8601,true).isValid()||!moment.tz.zone(zone)||+start<=+this.now())throw Object.assign(staffError('PAST_OR_INVALID_SLOT'),{availabilityReason:availabilityReason({business:scope.business,startAt:start,endAt:new Date(+start+raw.durationMinutes*60000),now:this.now(),decision:{code:Number.isFinite(+start)&&+start<=+this.now()?'PAST_SLOT':'INVALID_INTERVAL'}})});
      let decision;const end=new Date(+start+raw.durationMinutes*60000),ok=await isSlotAvailable({startAt:start,onRejection:d=>{decision=d;},barber:scope.business,date:moment(start).tz(zone).format('YYYY-MM-DD'),time:moment(start).tz(zone).format('h:mm A'),durationMinutes:raw.durationMinutes,excludeAppointmentId,findConflict:q=>this.AppointmentModel.findOne(q).select('_id startAt endAt').lean(),externalAvailability:input=>this.checkExternal(input),observe:()=>{}});
      if(!ok)throw Object.assign(staffError('UNAVAILABLE'),{availabilityReason:availabilityReason({business:scope.business,startAt:start,endAt:end,now:this.now(),decision})});return {staffCalendarId:null,serviceId,service:raw.name,startAt:start,endAt:end,price:raw.price,durationMinutes:raw.durationMinutes};
    }
    if(calendarId!=='ANY'&&!id(calendarId)) throw staffError('INVALID_CALENDAR');
    if(scope.business.productType==='individual'){const retained=excludeAppointmentId&&id(calendarId)&&await this.AppointmentModel.findOne({_id:excludeAppointmentId,barberId:businessId,staffCalendarId:calendarId}).select('_id').lean();if(!retained)throw staffError('INDEPENDENT_OWNER_CALENDAR_REQUIRED');}
    const calendars=await this.CalendarModel.find({businessId,active:true,...(calendarId==='ANY'?{}:{_id:calendarId}),...(scope.calendarIds===null?{}:{_id:{$in:scope.calendarIds.filter(v=>calendarId==='ANY'||v===calendarId)}})}).sort({_id:1}).limit(100).lean();
    if(!calendars.length)throw staffError('STAFF_NOT_ELIGIBLE');
    const {buildCandidateConflictQuery}=await import('../atomicScheduleMutation.js');
    for(const calendar of calendars) {
      try {
        const selected=await resolveStaffSchedule({business:scope.business,calendar,serviceId,startAt,now:this.now(),externalAvailability:input=>this.checkExternal(input,calendar._id),excludeAppointmentId,
          findConflict:query=>this.AppointmentModel.findOne({$and:[query,{$or:[{staffCalendarId:calendar._id},{staffCalendarId:{$exists:false}},{staffCalendarId:null}]}]}).select('_id startAt endAt').lean()});
        const conflict=await this.AppointmentModel.findOne(buildCandidateConflictQuery({barberId:businessId,staffCalendarId:calendar._id,startAt:selected.startAt,endAt:selected.endAt,bufferMinutes:scope.business.availability?.bufferMinutes,excludeAppointmentId})).select('_id startAt endAt').lean();if(conflict)throw Object.assign(staffError('UNAVAILABLE'),{availabilityReason:availabilityReason({business:scope.business,startAt:selected.startAt,endAt:selected.endAt,now:this.now(),calendarScoped:true,decision:conflictDecision({startAt:selected.startAt,endAt:selected.endAt,bufferMinutes:scope.business.availability?.bufferMinutes,conflict})})});
        return selected;
      } catch(e) {if(!['SERVICE_NOT_QUALIFIED','BUSINESS_UNAVAILABLE','STAFF_UNAVAILABLE','STAFF_ABSENT','UNAVAILABLE'].includes(e.reasonCode))throw e;if(calendarId!=='ANY')throw e;}
    }
    throw staffError('UNAVAILABLE');
  }
}
