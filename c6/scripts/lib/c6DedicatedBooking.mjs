import {CommercialUsage} from '../../services/billing/CommercialUsage.js';
import express from 'express';
import {mountPilotVoice,pilotVoicePaths} from '../../services/voice/retell/PilotVoice.js';
import {pilotVoiceIndexes} from '../../services/voice/retell/PilotCallBudgets.js';
import {createBusinessCanary} from '../../services/booking/BusinessCanary.js';
import {isPersonalCaller} from '../../services/phone/PersonalCallRules.js';
import Registration from '../../models/RetellCallRegistration.js';
import Appointment from '../../models/Appointment.js';
import Proposal from '../../models/RetellBookingProposal.js';
import Fence from '../../models/ScheduleFence.js';
import Calendar from '../../models/StaffCalendar.js';
import VoiceRecord from '../../models/VoiceCallRecord.js';
import Receipt from '../../models/RetellTranscriptReceipt.js';

export async function mountDedicatedBooking(app,{Barber,Assignment,commercial,keys,retell,origin,pin,customerPin=pin,provider,currentOwner,client}){
 const connection=Barber.db,db=connection.db,rings=db.collection('c6dedicatedrings');
 const models={Barber,Assignment,...Object.fromEntries(Object.entries({Registration,Appointment,Proposal,Fence,Calendar,VoiceRecord,Receipt})
  .map(([k,m])=>[k,connection.models[m.modelName]||connection.model(m.modelName,m.schema)]))};
 for(const model of Object.values(models)){await model.createCollection();await model.createIndexes();}
 await pilotVoiceIndexes(db,{apply:true});
 const owns=async(id,session)=>(await currentOwner(id,session))?._id===id;
 const dedicated={owns,async observedForwarding(id,parent){
  const ring=await rings.findOne({_id:parent,ownerId:id,operation:null,customerFallback:true,excluded:false},{projection:{forwardedLine:1}});
  return ring?.forwardedLine;
 },async permitsFallback(id,params){
  return !!await rings.findOne({_id:params.CallSid,ownerId:id,operation:null,customerFallback:true,excluded:false})&&
   !await isPersonalCaller(db,id,params.From);
 }};
 const previous=commercial.service.answering.environment,canary=createBusinessCanary({connection});
 commercial.service.answering.environment=async(id,options={})=>{
  if(!await owns(id,options.session))return previous(id,options);
  try{await canary.assert(id,'BOOKING',options);return {allowed:true,codes:[],fallback:'HUMAN_APP_THEN_UNAVAILABLE'};}
  catch{return {allowed:false,codes:['PILOT_BUSINESS_ADMISSION_REQUIRED'],fallback:'HUMAN_APP_THEN_UNAVAILABLE'};}
 };
 const usage=new CommercialUsage({repository:commercial.service.repository,now:commercial.service.now,usable:a=>commercial.service.usable(a),
  maxCallSeconds:300,minimumCallSeconds:commercial.usage.maxCallSeconds,reserveCompletionSecond:true});
 const routers=new Map();
 async function forOwner(id,heading){
  const key=id+':'+heading.agentId+':'+heading.agentVersion;
  if(!routers.has(key)){
   const owner=await currentOwner(id);if(!owner)throw Error('FORWARDING_OWNER_MISMATCH');
   const destination=owner.destination;
   const router=express.Router();
   const ready=mountPilotVoice(router,{config:{target:connection.name,businessId:id,origin:new URL(origin).origin,transcripts:true,transcriptDays:30},
    connection,models,commercial:{...commercial,usage},provider,signingKey:retell.signingKey,twilioToken:keys.token,accountSid:keys.accountSid,did:destination,
    heading:{agentId:heading.agentId,agentVersion:heading.agentVersion,language:'en'},readRoute:()=>owns(id),pathPrefix:'/c6',dedicated:{...dedicated,destination,async abandonedBeforeAnswer(parent){
     const call=await client.calls(parent).fetch();
     return call.sid===parent&&call.accountSid===keys.accountSid&&call.to===destination&&call.direction==='inbound'&&
      ['no-answer','busy','failed','canceled'].includes(call.status)&&Number(call.duration)===0&&call.duration!=null;
    }}})
    .then(()=>router).catch(e=>{routers.delete(key);throw e;});
   routers.set(key,ready);
  }
  return routers.get(key);
 }
 // Route by a durable server-owned parent record. Each selected router independently validates the provider signature and live binding.
 async function dispatch(q,r,next){
  try{
   let parent;
   if(Buffer.isBuffer(q.body)){
    let call;try{call=JSON.parse(q.body).call;}catch{return next();}
    if(typeof call?.call_id!=='string')return next();
    parent=(await models.Registration.findOne({providerCallId:call.call_id}).select('_id').lean())?._id;
   }else parent=q.path===pilotVoicePaths.screen||q.path===pilotVoicePaths.status?q.body?.ParentCallSid:q.body?.CallSid;
   if(typeof parent!=='string')return next();
   const ring=await rings.findOne({_id:parent,customerFallback:true,operation:null,excluded:false});
   if(!ring)return next();
   const registration=await models.Registration.findById(parent).select('agentId agentVersion').lean();
   const heading=registration?[customerPin,pin].find(h=>h.agentId===registration.agentId&&h.agentVersion===registration.agentVersion):customerPin;
   if(!heading)return next();
   const router=await forOwner(ring.ownerId,heading),original=q.originalUrl;
   q.originalUrl='/c6'+original;
   router(q,r,err=>{q.originalUrl=original;next(err);});
  }catch{r.sendStatus(503);}
 }
 app.post(['/api/voice/line-check/customer-fallback',pilotVoicePaths.screen,pilotVoicePaths.status,pilotVoicePaths.complete],
  express.urlencoded({extended:false,limit:'16kb'}),dispatch);
 app.post('/api/voice/retell/*tail',express.raw({type:'application/json',limit:'128kb',inflate:false}),dispatch);
}
