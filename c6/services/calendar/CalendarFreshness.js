import {performance} from 'node:perf_hooks';
// Network refresh happens before booking transactions. Commit still fences the published snapshot.
const reject=(reasonCode,refresh)=>Object.assign(Error(reasonCode),{reasonCode,refresh,readReason:reasonCode});
export class CalendarFreshness {
 constructor({sync,service,now=service.now}){Object.assign(this,{sync,service,now});this.inflight=new Map();}
 coverage(timeZone){const {from,to}=this.sync.horizon(timeZone);return {from:from.toISOString(),to:to.toISOString()};}
 async refreshSource(source){
  if(this.inflight.has(source._id))return this.inflight.get(source._id);
  const pending=(async()=>{try{return await this.sync.sync(source._id);}catch(e){if(e.reasonCode!=='CALENDAR_SYNC_BUSY')throw e;const until=performance.now()+5500;while(performance.now()<until){const s=await this.service.CalendarSource.findById(source._id).lean();if(s?.status==='READY'&&!s.dirty&&+new Date(s.lastSyncedAt)>+this.now()-20000)return {status:'READY',coalesced:true};if(!s?.syncLockUntil||+new Date(s.syncLockUntil)<=+this.now())throw e;await new Promise(r=>setTimeout(r,100));}throw e;}})().finally(()=>this.inflight.delete(source._id));this.inflight.set(source._id,pending);return pending;
 }
 async readRange({accountId,businessId,calendarId,startAt,endAt,timeZone}){
  const access=await this.service.accessScope(accountId,businessId),coverage=this.coverage(timeZone),start=new Date(startAt),end=new Date(endAt),deadline=performance.now()+6000;
  const sources=await this.service.CalendarSource.find({businessId,status:{$ne:'DISABLED'},...(calendarId==='OWNER'?{staffCalendarId:null}:calendarId?{staffCalendarId:calendarId}:access.calendarIds===null?{}:{staffCalendarId:{$in:access.calendarIds}})}).limit(21).lean();
  if(!sources.length)return {status:'NOT_REQUIRED',automaticMutationRetry:false};
  if(sources.length>20)return {status:'UNAVAILABLE',reasonCode:'RANGE_SOURCE_LIMIT',automaticMutationRetry:false};
  if(start<new Date(coverage.from)||end>new Date(coverage.to))return {status:'OUTSIDE_COVERAGE',coverage,reasonCode:'CALENDAR_COVERAGE_UNAVAILABLE',automaticMutationRetry:false};
  let refreshedCount=0;
  for(const source of sources){
   if(source.status==='READY'&&!source.dirty&&source.generation&&+new Date(source.lastSyncedAt)>+this.now()-20000&&+new Date(source.rangeStart)<=+start&&+new Date(source.rangeEnd)>=+end)continue;
   if(['DIVERGED','DISCONNECTED'].includes(source.status))return {status:source.status==='DIVERGED'?'CONFLICT':'RECONNECT_REQUIRED',reasonCode:source.lastError||'CALENDAR_RECONNECT_REQUIRED',automaticMutationRetry:false};
   if(source.status==='UNAVAILABLE'&&+new Date(source.nextPollAt)>+this.now())return {status:'BACKOFF',reasonCode:source.lastError||'AVAILABILITY_UNVERIFIED',retryAt:new Date(source.nextPollAt).toISOString(),automaticMutationRetry:false};
   let timer;try{await Promise.race([this.refreshSource(source),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(Error(),{reasonCode:'CALENDAR_SYNC_BUSY'})),Math.max(1,deadline-performance.now()));})]);refreshedCount++;}catch(e){const s=await this.service.CalendarSource.findById(source._id).select('lastError nextPollAt').lean();return {status:e.reasonCode==='CALENDAR_SYNC_BUSY'?'REFRESH_IN_PROGRESS':'UNAVAILABLE',reasonCode:s?.lastError||e.reasonCode||'AVAILABILITY_UNVERIFIED',...(s?.nextPollAt?{retryAt:new Date(s.nextPollAt).toISOString()}:{}),automaticMutationRetry:false};}finally{clearTimeout(timer);}
  }
  return {status:'READY',refreshedCount,maximumAgeMs:30000,automaticMutationRetry:false};
 }
 async ensure({businessId,staffCalendarId=null,startAt,endAt}){
  const business=await this.service.Barber.findById(businessId).select('availability.timezone').lean();
  const start=new Date(startAt),end=new Date(endAt),coverage=this.coverage(business?.availability?.timezone);
  if(!Number.isFinite(+start)||!Number.isFinite(+end)||end<=start||+end-+start>31*86400000)throw reject('INVALID_CALENDAR_REQUEST');
  const sources=await this.service.CalendarSource.find({businessId,required:true,staffCalendarId}).limit(21).lean();
  if(!sources.length)return {status:'NOT_REQUIRED',coverage,sourceCount:0,refreshedCount:0};
  if(sources.length>20)throw reject('AVAILABILITY_UNVERIFIED',{status:'UNAVAILABLE',automaticRetry:false});
  if(start<new Date(coverage.from)||end>new Date(coverage.to))throw reject('CALENDAR_COVERAGE_UNAVAILABLE',{status:'OUTSIDE_COVERAGE',coverage,automaticRetry:false});
  const deadline=performance.now()+6000;let count=0;
  for(const source of sources){
   const connected=await this.service.CalendarConnection.findOne({_id:source.connectionId,status:'CONNECTED'}).select('_id').lean();
   if(!connected)throw reject('CALENDAR_RECONNECT_REQUIRED',{status:'RECONNECT_REQUIRED',automaticRetry:false});
   const fresh=source.status==='READY'&&!source.dirty&&source.generation&&+new Date(source.lastSyncedAt)>+this.now()-20000&&+new Date(source.rangeStart)<=+start&&+new Date(source.rangeEnd)>=+end;
   if(fresh)continue;
   if(source.lastError==='FREEBUSY_COPY_IDENTITY_UNVERIFIED')throw reject('AVAILABILITY_UNVERIFIED',{status:'EVENT_ACCESS_REQUIRED',nextAction:'RECONNECT_WITH_EVENT_READ_ACCESS',automaticRetry:false});
   if(source.status==='DIVERGED')throw reject('AVAILABILITY_UNVERIFIED',{status:'CONFLICT',automaticRetry:false});
   if(source.status==='UNAVAILABLE'&&+new Date(source.nextPollAt)>+this.now())throw reject('AVAILABILITY_UNVERIFIED',{status:'BACKOFF',retryAt:new Date(source.nextPollAt).toISOString(),automaticRetry:false});
   let timer;try{await Promise.race([this.refreshSource(source),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(Error('CALENDAR_SYNC_BUSY'),{reasonCode:'CALENDAR_SYNC_BUSY'})),Math.max(1,deadline-performance.now()));})]);count++;}catch(e){
    const current=await this.service.CalendarSource.findById(source._id).select('nextPollAt lastError').lean();
    throw reject('AVAILABILITY_UNVERIFIED',{status:e.reasonCode==='CALENDAR_SYNC_BUSY'?'REFRESH_IN_PROGRESS':'UNAVAILABLE',...(e.reasonCode==='CALENDAR_SYNC_BUSY'?{retryAt:new Date(+this.now()+5000).toISOString()}:current?.nextPollAt?{retryAt:new Date(current.nextPollAt).toISOString()}:{}),automaticRetry:false});
   }finally{clearTimeout(timer);}
  }
  const current=await this.service.CalendarSource.find({_id:{$in:sources.map(s=>s._id)}}).lean();
  if(current.some(s=>s.status!=='READY'||s.dirty||+new Date(s.lastSyncedAt)<=+this.now()-30000))throw reject('AVAILABILITY_UNVERIFIED',{status:'UNAVAILABLE',automaticRetry:false});
  return {status:'READY',coverage,sourceCount:sources.length,refreshedCount:count,freshUntil:new Date(Math.min(...current.map(s=>+new Date(s.lastSyncedAt)+30000))).toISOString()};
 }
 async authorized(accountId,businessId,input){
  if(!input||typeof input.startAt!=='string'||typeof input.endAt!=='string'||!/(Z|[+-]\d{2}:\d{2})$/.test(input.startAt)||!/(Z|[+-]\d{2}:\d{2})$/.test(input.endAt)||Object.keys(input).sort().join(',')!=='endAt,staffCalendarId,startAt'||input.staffCalendarId!==null&&!/^[a-f0-9]{24}$/.test(input.staffCalendarId))throw reject('INVALID_CALENDAR_REQUEST');
  await this.service.canary.assert(businessId,'CALENDAR');const scope=await this.service.accessScope(accountId,businessId),business=await this.service.Barber.findById(businessId).lean();
  if(business?.productType==='individual'&&input.staffCalendarId!==null)throw reject('INDEPENDENT_OWNER_CALENDAR_REQUIRED');if(business?.productType==='shop'&&input.staffCalendarId===null)throw reject('PRACTITIONER_LINK_REQUIRED');
  if(scope.calendarIds!==null&&(input.staffCalendarId===null||!scope.calendarIds.includes(input.staffCalendarId)))throw reject('FORBIDDEN');
  if(input.staffCalendarId&&!await this.service.StaffCalendar.findOne({_id:input.staffCalendarId,businessId,active:true}).select('_id').lean())throw reject('FORBIDDEN');
  const buffer=Math.max(0,Number(business.availability?.bufferMinutes)||0)*60000;
  return this.ensure({businessId,...input,startAt:new Date(+new Date(input.startAt)-buffer),endAt:new Date(+new Date(input.endAt)+buffer)});
 }
}
