import {ownerPushDecision} from './OwnerPushPreferences.js';
export async function enqueueOwnerAppointmentPush({appointment,previous,AppointmentModel,session,enabled=process.env.GLO_OWNER_APPOINTMENT_PUSH_ENABLED==='true',now=new Date()}){
 if(!enabled)return;
 const confirmed=s=>s==='confirmed'||s==='rescheduled';
 let kind;
 if(confirmed(appointment.status)&&!confirmed(previous?.status))kind='APPOINTMENT_CREATED';
 else if(confirmed(previous?.status)&&appointment.status==='canceled')kind='APPOINTMENT_CANCELLED';
 else if(confirmed(previous?.status)&&confirmed(appointment.status)&&
   (+new Date(previous.startAt)!==+new Date(appointment.startAt)||+new Date(previous.endAt)!==+new Date(appointment.endAt)))kind='APPOINTMENT_RESCHEDULED';
 else return;
 const revision=appointment.scheduleRevision||0,_id=`owner:${appointment._id}:${revision}:${kind}`;
 await AppointmentModel.db.db.collection('ownerpushoutbox').updateOne({_id},{$setOnInsert:{accountId:String(appointment.barberId),appointmentId:String(appointment._id),revision,kind,status:'PENDING',attempts:0,createdAt:now,nextAttemptAt:now}},{upsert:true,session});
}
export class OwnerAppointmentPush{
 constructor({db,Barber,Appointment,provider,now=()=>new Date()}){Object.assign(this,{db,Barber,Appointment,provider,now});this.store=db.collection('ownerpushoutbox');}
 async ready(){await this.store.createIndex({status:1,nextAttemptAt:1});}
 async runOne(id){
  if(!this.provider?.enabled)return {status:'DISPATCH_DISABLED'};
  const row=await this.store.findOneAndUpdate({_id:id,status:'PENDING',nextAttemptAt:{$lte:this.now()}},{$set:{status:'SUBMITTING',startedAt:this.now()},$inc:{attempts:1}},{returnDocument:'after'});if(!row)return {status:'NOT_CLAIMED'};
  const finish=async(status,reasonCode,extra={})=>{const r=await this.store.updateOne({_id:id,status:'SUBMITTING'},{$set:{status,reasonCode,...extra}});return r.matchedCount?{status,reasonCode}:{status:'UNKNOWN',reasonCode:'SUBMISSION_RECONCILIATION_REQUIRED'};};
  try{
   const b=await this.Barber.findById(row.accountId).lean();
   if(!b||b.accountDeletedAt)return finish('SKIPPED','OWNER_UNAVAILABLE');
   const summary=row.kind==='AI_CALL_SUMMARY';
   let target,hasMessage=false;
   const usage=row.kind==='USAGE_THRESHOLD';
   if(usage){
    const newer=await this.store.findOne({accountId:row.accountId,kind:row.kind,period:row.period,threshold:{$gt:row.threshold}});
    const renewed=await this.db.collection('billingcommercialaccounts').findOne({businessId:row.accountId});
    if(newer||renewed&&((renewed.paidPeriodStart??'TRIAL')!==row.period||renewed.status==='ENDED'))return finish('SKIPPED','STALE_USAGE_NOTICE');
    target={threshold:row.threshold};
   }else if(summary){
    const call=await this.db.collection('voicecallrecords').findOne({_id:new this.Barber.base.Types.ObjectId(row.transcriptId),
     barberId:b._id,finalized:true,'metadata.provider':'retell','retellAnalysis.status':'AVAILABLE',retellExpiresAt:{$gt:this.now()}},{projection:{_id:1,'retellAnalysis.confirmedMessage':1}});
    if(!call)return finish('SKIPPED','SUMMARY_UNAVAILABLE');
    hasMessage=!!call.retellAnalysis?.confirmedMessage;
    target={transcriptId:row.transcriptId};
   }else{
    const a=await this.Appointment.findOne({_id:row.appointmentId,barberId:row.accountId}).lean();
    if(!a||(a.scheduleRevision||0)!==row.revision)return finish('SKIPPED','STALE_APPOINTMENT');
    target={appointmentId:row.appointmentId};
   }
   const decision=await ownerPushDecision({db:this.db,accountId:row.accountId,type:row.kind});if(!decision.allowed)return finish('SKIPPED',decision.reasonCode);
   if(typeof b.expoPushToken!=='string'||!/^Expo(nent)?PushToken\[[^\]]+\]$/.test(b.expoPushToken))return finish('SKIPPED','PUSH_TOKEN_REQUIRED');
   const preferences=await this.db.collection('accountpreferences').findOne({accountId:row.accountId}),es=preferences?.uiLanguage==='es';
   const title=usage?(es?`Has usado el ${row.threshold}% de tus minutos incluidos`:`${row.threshold}% of included minutes used`):hasMessage?(es?'Mensaje para ti':'Message for you'):(es?{AI_CALL_SUMMARY:'Resumen de llamada disponible',APPOINTMENT_CREATED:'Nueva cita',APPOINTMENT_CANCELLED:'Cita cancelada',APPOINTMENT_RESCHEDULED:'Cita actualizada'}:{AI_CALL_SUMMARY:'Call summary ready',APPOINTMENT_CREATED:'New appointment',APPOINTMENT_CANCELLED:'Appointment cancelled',APPOINTMENT_RESCHEDULED:'Appointment updated'})[row.kind];
   if(!await this.Barber.exists({_id:b._id,accountDeletedAt:null,expoPushToken:b.expoPushToken}))return finish('SKIPPED','PUSH_TOKEN_REQUIRED');
   const result=await this.provider.send({to:b.expoPushToken,title,body:es?'Abra Glō para ver los detalles.':'Open Glō for details.',data:{type:row.kind,barberId:row.accountId,...target}});
   return finish('SUBMITTED',null,{ticketId:result.ticketId,deliveryVerified:false});
  }catch(e){if(e.retryable&&row.attempts<3)return finish('PENDING','PROVIDER_RATE_LIMIT',{nextAttemptAt:new Date(+this.now()+60000*row.attempts)});return finish(e.definite?'FAILED':'UNKNOWN',e.definite?'PROVIDER_REJECTED':'SUBMISSION_RECONCILIATION_REQUIRED');}
 }
 async tick(){await this.store.updateMany({status:'SUBMITTING',startedAt:{$lte:new Date(+this.now()-30000)}},{$set:{status:'UNKNOWN',reasonCode:'WORKER_INTERRUPTED'}});const rows=await this.store.find({status:'PENDING',nextAttemptAt:{$lte:this.now()}}).sort({createdAt:1}).limit(10).toArray();for(const r of rows)await this.runOne(r._id);}
}
export function ownerExpoTransport({enabled=false,http=fetch}={}){
 if(!enabled)return {enabled:false};
 return {enabled:true,async send(payload){const r=await http('https://exp.host/--/api/v2/push/send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...payload,sound:'default'}),signal:AbortSignal.timeout(8000)});if(!r.ok)throw Object.assign(Error('PROVIDER_REJECTED'),{retryable:r.status===429,definite:r.status<500});const body=await r.json(),ticket=body.data;if(ticket?.status==='error')throw Object.assign(Error('PROVIDER_REJECTED'),{definite:true});if(ticket?.status!=='ok'||typeof ticket.id!=='string')throw Error('UNKNOWN');return {ticketId:ticket.id};}};
}
