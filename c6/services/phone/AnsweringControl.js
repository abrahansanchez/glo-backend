import {createHash} from 'node:crypto';
import {commercialAccess} from '../billing/CommercialPolicy.js';
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const answeringError=(code,status=409)=>Object.assign(Error(code),{code,status});
const copy={
 OWNER_PAUSED:['You paused your receptionist.','Pausaste tu recepcionista.'],
 BILLING_RESTRICTED:['Review your subscription to restore answering.','Revisa tu suscripción para restablecer las respuestas.'],
 SETUP_INCOMPLETE:['Complete business and phone setup.','Completa la configuración del negocio y del teléfono.'],
 ROUTING_NOT_READY:['Your phone routing is not ready.','El enrutamiento de tu teléfono no está listo.'],
 USAGE_RESTRICTED:['Your available calling allowance is insufficient.','Tu saldo disponible de llamadas es insuficiente.'],
 ENVIRONMENT_DENIED:['Calling is not authorized in this environment.','Las llamadas no están autorizadas en este entorno.'],
 OPERATIONAL_FAILURE:['Answering status could not be verified. Try again later.','No se pudo verificar el estado de las respuestas. Inténtalo más tarde.'],
 LEGACY_STOPPED:['Stop AI is active. Resuming requires a separate supported recovery.','Detener IA está activo. Reanudar requiere una recuperación compatible independiente.'],
 LEGACY_ANSWERING_DISABLED:['The previous answering control is disabled. Review it with support.','El control anterior de respuestas está desactivado. Revísalo con soporte.']};
export const answeringCondition=(category,code=category)=>({category,code,message:{en:copy[category][0],es:copy[category][1]}});
export const ownerPaused=a=>a?.answeringControl?.ownerPaused===true;
export const answeringBalance=(a,now)=>Number(a?.includedRemaining||0)+(a?.status==='ACTIVE'?(a.packs||[]).filter(p=>!p.revoked&&+new Date(p.expiresAt)>+now).reduce((n,p)=>n+p.remaining,0):0);

// Environment authority is read separately from owner preference. A command
// cannot create an admission, reset a budget or enable a provider transport.
export function answeringEnvironment({env}){return async()=>{
 const fallback=env.GLO_DEDICATED_GOOGLE_ACCEPTANCE==='true'?'UNAVAILABLE_HANGUP':'HUMAN_APP_THEN_UNAVAILABLE';
 if(env.GLO_DEDICATED_GOOGLE_ACCEPTANCE==='true'){
  return {allowed:false,codes:['EXPLICIT_CALL_ADMISSION_REQUIRED'],fallback};
 }
 return {allowed:false,codes:['VOICE_ADMISSION_ADAPTER_REQUIRED'],fallback};
};}
export function dedicatedAnsweringEnvironment({db,businessId,runId,fingerprint,otherwise,now=()=>new Date()}){return async(id,{session,fence=false}={})=>{if(id!==businessId)return otherwise(id,{session,fence});const store=db.collection('singleretellacceptance'),run=await store.findOne({_id:runId,fingerprint},{session}),budget=await db.collection('retellsandboxbudgets').findOne({_id:runId},{session}),admission=await db.collection('bookingphaseadmissions').findOne({_id:businessId,enabled:true,capabilities:'BOOKING',expiresAt:{$gt:now()}},{session}),codes=[];if(!run)codes.push('CALL_ADMISSION_REQUIRED');if(run?.stopped)codes.push('CALL_ADMISSION_STOPPED');if(budget)codes.push('CALL_ADMISSION_CONSUMED');if(!admission)codes.push('BUSINESS_ADMISSION_REQUIRED');if(!codes.length&&fence){const f=await store.updateOne({_id:runId,fingerprint,stopped:false},{$inc:{answeringFence:1}},{session});if(f.matchedCount!==1)codes.push('CALL_ADMISSION_STOPPED');}return {allowed:codes.length===0,codes,fallback:'UNAVAILABLE_HANGUP'};};}

export class AnsweringControl{
 constructor({commercial,Barber,environment}){Object.assign(this,{commercial,Barber,environment});this.db=commercial.repository.db;}
 scope(accountId,businessId){if(typeof businessId!=='string'||!/^[a-f0-9]{24}$/.test(businessId))throw answeringError('ANSWERING_BUSINESS_REQUIRED',400);if(accountId!==businessId)throw answeringError('ANSWERING_BUSINESS_FORBIDDEN',403);}
 async owner(accountId,businessId,session){this.scope(accountId,businessId);const query=this.Barber.findById(accountId),b=await(session?query.session(session):query).lean();if(!b||b.accountDeletedAt)throw answeringError('UNAUTHORIZED',401);if(b.staffOnlyAccount||!['individual','shop'].includes(b.productType))throw answeringError('OWNER_ACCOUNT_REQUIRED',403);return b;}
 async project(b,a,{session,fence=false,forwardedLine}={}){
  const now=this.commercial.now(),conditions=[];
  if(ownerPaused(a))conditions.push(answeringCondition('OWNER_PAUSED'));
  if(a?.stopped)conditions.push(answeringCondition('LEGACY_STOPPED'));
  if(b.aiMode===false)conditions.push(answeringCondition('LEGACY_ANSWERING_DISABLED'));
  const access=commercialAccess(a,now);if(!access.eligible)conditions.push(answeringCondition('BILLING_RESTRICTED',access.reasonCode));
  let phone;try{phone=await this.commercial.phoneState(b);}catch{conditions.push(answeringCondition('OPERATIONAL_FAILURE','PHONE_STATUS_UNAVAILABLE'));}
  const forwardedThisCall=!!forwardedLine?.providerSid&&forwardedLine.providerSid===b.inboundRoutingSid&&
   forwardedLine.destination===b.inboundRoutingNumber&&forwardedLine.publicNumber===b.forwardFromNumber;
  if(phone){if(!phone.businessComplete)conditions.push(answeringCondition('SETUP_INCOMPLETE'));if(!phone.assignedAuthorized||!['new_number','forward_existing'].includes(phone.strategy)||phone.strategy==='forward_existing'&&!forwardedThisCall&&!(phone.forwardingSetupReady??phone.forwardingVerified))conditions.push(answeringCondition('ROUTING_NOT_READY'));}
  if(a&&(a.debt>0||answeringBalance(a,now)<(this.commercial.maxCallSeconds||120)||Math.floor((+new Date(a.serviceEndsAt)-+now)/1000)<(this.commercial.maxCallSeconds||120)))conditions.push(answeringCondition('USAGE_RESTRICTED',a.debt>0?'USAGE_RECONCILIATION_REQUIRED':'AI_CAPACITY_INSUFFICIENT_FOR_BOUNDED_CALL'));
  let environment;try{environment=await this.environment(String(b._id),{session,fence});if(environment.allowed!==true)for(const code of environment.codes||['ENVIRONMENT_DENIED'])conditions.push(answeringCondition('ENVIRONMENT_DENIED',code));}catch{conditions.push(answeringCondition('OPERATIONAL_FAILURE','ENVIRONMENT_STATUS_UNAVAILABLE'));}
  const blockers=conditions.filter(c=>c.category!=='OWNER_PAUSED');
  return {contract:'answering-control-v1',businessId:String(b._id),ownerPaused:ownerPaused(a),revision:a?.answeringControl?.revision||0,
   answeringEnabled:conditions.length===0,state:conditions.some(c=>c.category==='OPERATIONAL_FAILURE')?'UNAVAILABLE':conditions.length?'OFF':'ANSWERING',conditions,
   actions:{canPause:!!a&&!ownerPaused(a)&&!a.stopped,canResume:!!a&&ownerPaused(a)&&blockers.length===0},resumeBlockedBy:blockers.map(c=>c.code),
   legacyStop:{active:a?.stopped===true,reversibleByResume:false,path:'/api/billing/answering/stop'},
   activeCalls:{policy:'KEEP_ALREADY_ADMITTED_CALLS',pauseRequestsProviderStop:false,existingToolAuthorityUnchanged:true},
   incoming:{strategy:b.numberStrategy||b.phoneNumberStrategy||null,language:b.preferredLanguage==='es'?'es':'en',fallback:environment?.fallback||'UNAVAILABLE_HANGUP',carrierForwardingChanged:false,carrierVoicemailObserved:false},
   billingUnchanged:true,usageUnchanged:true,admissionAuthorityUnchanged:true};
 }
 async read(accountId,businessId){const b=await this.owner(accountId,businessId);return this.project(b,await this.commercial.repository.account(businessId));}
 async readBusiness(businessId,forwardedLine){const b=await this.owner(businessId,businessId);return this.project(b,await this.commercial.repository.account(businessId),{forwardedLine});}
 key(accountId,key){if(typeof key!=='string'||!/^[A-Za-z0-9_-]{16,128}$/.test(key))throw answeringError('IDEMPOTENCY_KEY_REQUIRED',400);return 'answering:'+digest([accountId,key]);}
 async command(accountId,action,input,key){if(!input||Object.keys(input).sort().join(',')!=='businessId,expectedRevision'||!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0||!['PAUSE','RESUME'].includes(action))throw answeringError('INVALID_ANSWERING_REQUEST',400);await this.owner(accountId,input.businessId);const _id=this.key(accountId,key),requestHash=digest([accountId,action,input.businessId,input.expectedRevision]);
  const recorded=await this.commercial.repository.transaction(async({session,accounts,events})=>{
   const old=await events.findOne({_id},{session});if(old){if(old.requestHash!==requestHash)throw answeringError('IDEMPOTENCY_CONFLICT');return {...old.result,replayed:true};}
   const b=await this.owner(accountId,input.businessId,session),a=await accounts.findOne({businessId:input.businessId},{session});if(!a)throw answeringError('ACCEPTED_OFFER_REQUIRED');if((a.answeringControl?.revision||0)!==input.expectedRevision)throw answeringError('ANSWERING_STATE_CHANGED');
   if(action==='PAUSE'&&a.stopped)throw answeringError('ANSWERING_LEGACY_STOP_ACTIVE');
   if(action==='RESUME'){const state=await this.project(b,a,{session,fence:true});if(state.resumeBlockedBy.length){const e=answeringError('ANSWERING_RESUME_BLOCKED');e.answering=state;throw e;}}
   const paused=action==='PAUSE',changed=ownerPaused(a)!==paused,revision=input.expectedRevision+1;
   // Fencing the owner document serializes against supported setup/role changes;
   // the commercial document serializes with billing and new-call reservations.
   const f=await this.Barber.collection.updateOne({_id:b._id},{$inc:{answeringControlFence:1}},{session});if(f.matchedCount!==1)throw answeringError('ANSWERING_STATE_CHANGED');await accounts.updateOne({_id:a._id},{$set:{answeringControl:{ownerPaused:paused,revision,changedAt:new Date()}}},{session});
   const result={status:'APPLIED',action,changed,ownerPaused:paused,revision,activeCallStopRequested:false};await events.insertOne({_id,businessId:input.businessId,kind:'ANSWERING_CONTROL',requestHash,result,createdAt:new Date()},{session});return {...result,replayed:false};
  });return {operation:recorded,answering:await this.read(accountId,input.businessId)};
 }
 async reconcile(accountId,businessId,key){await this.owner(accountId,businessId);const row=await this.db.collection('billingusageevents').findOne({_id:this.key(accountId,key),businessId,kind:'ANSWERING_CONTROL'});if(!row)throw answeringError('ANSWERING_COMMAND_NOT_FOUND',404);return {operation:{...row.result,replayed:true},answering:await this.read(accountId,businessId)};}
}

export async function legacyAnsweringAllowed(app,businessId){try{return (await app?.locals?.answeringControl?.readBusiness(businessId))?.answeringEnabled===true;}catch{return false;}}
export function unavailableWords(language){return language==='es'?'No podemos atender esta llamada en este momento. Inténtalo más tarde.':'We cannot answer this call right now. Please try again later.';}
