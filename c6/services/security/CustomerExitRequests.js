import {createHash} from 'node:crypto';
import {identityError as fail} from './ProviderIdentity.js';
export const numberExitCollection='customerexitnumberrequests';
export const hasPendingNumberExit=(db,id,session)=>db.collection(numberExitCollection).findOne({businessId:id,open:true},{session,projection:{_id:1}});
const kinds=['TRANSFER','RELEASE'];
const keyValid=k=>/^[A-Za-z0-9_-]{16,128}$/.test(k||'');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');

export function pilotExitPolicy(env,target){
 const mode=env.GLO_PILOT_EXIT_REQUEST_MODE||'OFF';
 if(mode==='OFF')return null;
 // No public retention terms or real actions can be inferred from a fixture.
 if(mode!=='DISPOSABLE'||
   !/^glo_independent_pilot_disposable(?:_[a-z0-9]+)?$/.test(target||'')||
   env.GLO_COMMERCIAL_PROVIDER_EXECUTION_ENABLED==='true'||env.GLO_PILOT_VOICE_INGRESS_ENABLED==='true'||
   env.GLO_PILOT_PHONE_READ_ENABLED==='true'||env.GLO_GOOGLE_CALENDAR_DISPATCH_ENABLED==='true'||env.GLO_PILOT_COMMERCIAL_AUTHORITY_DB)
  throw fail('EXIT_DISPOSABLE_POLICY_REQUIRED');
 return Object.freeze({version:'disposable-exit-review-v1',mode:'DISPOSABLE',holdReviewDays:30,
   estimatedRetentionFeeMinor:0,currency:'USD',customerTerms:false,providerExecution:false});
}

export async function verifyExitNumberIndexes(db,{apply=false}={}){
 const store=db.collection(numberExitCollection),key={businessId:1};
 if(apply)await store.createIndex(key,{name:'one_open_number_exit',unique:true,partialFilterExpression:{open:true}});
 if(!(await store.indexes()).some(i=>JSON.stringify(i.key)===JSON.stringify(key)&&i.unique&&i.partialFilterExpression?.open===true))
  throw fail('EXIT_NUMBER_INDEX_REQUIRED');
}

export class NumberExitRequests{
 constructor({connection,Barber,Assignment,policy,recoveryUrl,now=()=>new Date()}){
  Object.assign(this,{connection,Barber,Assignment,policy,recoveryUrl,now});this.db=connection.db;
 }
 public(row){return {operationId:row._id,kind:row.kind,status:row.status,createdAt:row.createdAt,
  policyVersion:row.policyVersion,protectsNumberFromRelease:row.open===true,providerCompletionConfirmed:false,
  releaseAuthorized:false,simulation:true,reasonCode:row.reasonCode||null,
  nextAction:row.open?'WAIT_FOR_OPERATOR_REVIEW':row.status==='SIMULATED_FAILED'?'REVIEW_FAILURE':'NONE'};}
 async owner(id,session){
  let q=this.Barber.findById(id);
  if(session)q=q.session(session);
  const b=await q.lean();
  if(!b||b.staffOnlyAccount||b.accountDeletedAt||b.productType!=='individual')throw fail('OWNER_ACCOUNT_REQUIRED',403);
  let a=this.Assignment.findOne({barberId:b._id,role:'inbound_routing',status:{$in:['assigned','retained']}});
  if(session)a=a.session(session);
  a=await a.lean();
  const bound=a&&a.provider==='twilio'&&a.providerSid===b.inboundRoutingSid&&a.phoneNumber===b.inboundRoutingNumber&&
   /^\+[1-9]\d{7,14}$/.test(a.phoneNumber||'')&&a.phoneNumber===a.numberKey;
  return {b,assignment:bound?a:null};
 }
 async overview(id){
  const {b,assignment}=await this.owner(id);
  const pending=await hasPendingNumberExit(this.db,id);
  const deletionLocked=await this.db.collection('accountdeletions').findOne({accountId:id,status:{$in:['PROCESSING','COMPLETED']}},{projection:{_id:1}});
  const store=this.db.collection(numberExitCollection);
  const row=pending?await store.findOne({_id:pending._id,businessId:id}):await store.findOne({businessId:id},{sort:{createdAt:-1,_id:-1}});
  return {contract:'pilot-number-exit-v1',policy:this.policy,recoveryUrl:this.recoveryUrl,
   strategy:b.numberStrategy||b.phoneNumberStrategy||null,originalCarrierNumberUnaffected:true,
   allowedActions:assignment&&!deletionLocked&&(!row||row.status==='SIMULATED_FAILED')?kinds:[],operation:row?this.public(row):null,releaseAuthorized:false};
 }
 async lookup(id,key){
  await this.owner(id);
  if(!keyValid(key))throw fail('IDEMPOTENCY_KEY_REQUIRED',400);
  const row=await this.db.collection(numberExitCollection).findOne({_id:hash([id,key]),businessId:id});
  return row?{operation:this.public(row)}:{operation:null};
 }
 async request(id,input,key){
  if(!keyValid(key))throw fail('IDEMPOTENCY_KEY_REQUIRED',400);
  if(!input||Object.keys(input).sort().join(',')!=='confirmed,kind,policyVersion'||input.confirmed!==true||!kinds.includes(input.kind))
   throw fail('EXPLICIT_NUMBER_EXIT_CONFIRMATION_REQUIRED',400);
  const _id=hash([id,key]),requestHash=hash([input.kind,input.policyVersion]),store=this.db.collection(numberExitCollection);
  const replay=old=>{
   if(old.requestHash!==requestHash)throw fail('IDEMPOTENCY_CONFLICT',409);
   return {operation:this.public(old),replayed:true};
  };
  try{
   return await this.connection.transaction(async session=>{
    const {b,assignment}=await this.owner(id,session);
    const old=await store.findOne({_id,businessId:id},{session});
    if(old)return replay(old);
    if(input.policyVersion!==this.policy.version)throw fail('EXIT_POLICY_CHANGED',409);
    if(!assignment)throw fail('ASSIGNED_NUMBER_REQUIRED',409);
    if(await hasPendingNumberExit(this.db,id,session))throw fail('NUMBER_EXIT_ALREADY_PENDING',409);
    if(await this.db.collection('accountdeletions').findOne({accountId:id,status:{$in:['PROCESSING','COMPLETED']}},{session}))
     throw fail('DELETION_EXIT_ACTION_REVIEW_REQUIRED',409);
    if(await store.findOne({businessId:id,assignmentId:String(assignment._id),status:{$in:['SIMULATED_TRANSFERRED','SIMULATED_RELEASED']}},{session}))
     throw fail('NUMBER_EXIT_ALREADY_RESOLVED',409);
    // Fence source ownership and the exact DID against concurrent setup changes.
    const fenced=await this.Assignment.collection.updateOne({_id:assignment._id,providerSid:assignment.providerSid,
     status:assignment.status},{$inc:{numberExitFence:1}},{session});
    const ownerFenced=await this.Barber.collection.updateOne({_id:b._id,inboundRoutingSid:assignment.providerSid},
     {$inc:{numberExitFence:1}},{session});
    if(fenced.matchedCount!==1||ownerFenced.matchedCount!==1)throw fail('NUMBER_ASSIGNMENT_CHANGED',409);
    const row={_id,businessId:id,assignmentId:String(assignment._id),providerSid:assignment.providerSid,
      requestHash,kind:input.kind,open:true,status:'REQUESTED',policyVersion:input.policyVersion,createdAt:this.now()};
    await store.insertOne(row,{session});return {operation:this.public(row),replayed:false};
   });
  }catch(e){
   if(e?.code!==11000)throw e;
   const row=await store.findOne({_id,businessId:id});
   if(row)return replay(row);
   throw fail('NUMBER_EXIT_ALREADY_PENDING',409);
  }
 }
}
