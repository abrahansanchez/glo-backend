import {createHash,randomUUID} from 'node:crypto';import jwt from 'jsonwebtoken';import {identityError as fail} from './ProviderIdentity.js';
import {hasOpenAppointments} from './PilotExitReadiness.js';
import {hasPendingNumberExit} from './CustomerExitRequests.js';
import {allCallMethod} from '../phone/AllCallForwarding.js';
const digest=v=>createHash('sha256').update(v).digest('hex');
// A durable deletion workflow; logout, process loss or app removal cannot erase
// pending work. No generic deleteMany cascade, number release or shared-shop erase.
export class AccountDeletion{
 constructor({identity,adapters={},retentionPolicy=null,exitPolicy=null,now=()=>new Date()}){Object.assign(this,{identity,adapters,retentionPolicy,exitPolicy,now});this.db=identity.db;}
 public(row){return {operationId:row._id,status:row.status,reasonCode:row.reasonCode||null,steps:row.steps.map(s=>({kind:s.kind,status:s.status,reasonCode:s.reasonCode||null})),accountRemoved:row.status==='COMPLETED'&&row.simulation!==true,carrierForwardingDisabled:false,numberReleaseAuthorized:false,...(row.turnOff?{turnOff:row.turnOff}:{}),...(row.simulation===true?{simulation:true}: {})};}
 receipt(row){return jwt.sign({deletionId:row._id,purpose:'DELETION_STATUS'},this.identity.secret,{expiresIn:'30d'});}
 async assertOwnership(b,session){
  if(b.productType!=='shop'||b.staffOnlyAccount)return;
  const id=String(b._id),checks=[];
  for(const [collection,filter]of [['staffmemberships',{businessId:b._id,active:true,accountId:{$ne:b._id}}],['staffinvitations',{businessId:{$in:[id,b._id]},status:'PENDING'}],['staffcalendars',{businessId:b._id,active:true,practitionerRole:'STAFF'}],['calendarconnections',{businessId:id,accountId:{$ne:id},status:{$ne:'DISCONNECTED'}}]])checks.push(await this.db.collection(collection).countDocuments(filter,{session}));
  if(checks.some(Boolean))throw fail('SHOP_OWNERSHIP_RESOLUTION_REQUIRED');
 }
 async request(id,{reauthToken,confirmed},key){
  if(confirmed!==true||typeof key!=='string'||!/^[A-Za-z0-9_-]{16,128}$/.test(key))throw fail('DELETION_CONFIRMATION_AND_KEY_REQUIRED',400);
  const operationId=digest(id+':'+key);
  let dispatch=false;
  const response=await this.identity.transaction(async session=>{
   const store=this.db.collection('accountdeletions'),existing=await store.findOne({accountId:id},{session});
   if(existing){if(existing._id!==operationId)throw fail('DELETION_ALREADY_PENDING');return {...this.public(existing),statusReceipt:this.receipt(existing),replayed:true};}
   const b=await this.identity.account(id,session);await this.identity.consume(id,reauthToken,'DELETE_ACCOUNT',session);
   if(b.staffOnlyAccount&&(b.stripeSubscriptionId||[b.twilioNumber,b.assignedTwilioNumber,b.inboundRoutingNumber].some(Boolean)||await this.db.collection('subscriptions').countDocuments({barber:b._id,status:{$in:['active','trialing','past_due','unpaid']}},{session})))throw fail('STAFF_PERSONAL_RESOURCES_REVIEW_REQUIRED');
   if(await this.db.collection('accountidentityrevocations').findOne({accountId:id,status:{$ne:'COMPLETE'}},{session}))throw fail('IDENTITY_UNLINK_PENDING');
   await this.assertOwnership(b,session);
   const immediate=b.productType==='individual'&&!b.staffOnlyAccount&&!!this.adapters.endIndependentBilling&&!this.exitPolicy;
   await this.identity.Barber.collection.updateOne({_id:b._id},immediate?
    {$set:{accountDeletedAt:this.now()},$inc:{sessionVersion:1,authIdentityRevision:1}}:
    {$inc:{authIdentityRevision:1}},{session});
   const kinds=b.staffOnlyAccount?['GOOGLE','MEMBERSHIPS','PROVIDER_IDENTITIES','RETAINED_DATA','ACCOUNT']:['BILLING','GOOGLE','PHONE_HOLD','MEMBERSHIPS','PROVIDER_IDENTITIES','RETAINED_DATA','ACCOUNT'];
   const numberPending=this.exitPolicy&&!b.staffOnlyAccount&&await hasPendingNumberExit(this.db,id,session);
   const row={_id:operationId,accountId:id,product:b.productType||null,staffOnly:b.staffOnlyAccount===true,
    ...(immediate?{endAccessNow:true}:{}),status:numberPending?'WAITING':'PENDING',...(numberPending?{reasonCode:'NUMBER_DISPOSITION_PENDING'}:{}),...(this.exitPolicy?{simulation:true}:{}),
    steps:kinds.map(kind=>({kind,status:'PENDING'})),createdAt:this.now(),leaseUntil:null};
   if(immediate&&b.numberStrategy==='forward_existing'){
    const selected=(await this.db.collection('journeynumberchoices').findOne({_id:id},{session}))?.selected;
    if(selected?.strategy==='forward_existing'&&selected.number===b.forwardToNumber&&selected.publicNumber===b.forwardFromNumber&&selected.carrier===b.forwardingCarrier){
     const method=allCallMethod(selected,'restoration');
     row.turnOff=method?{...method,legacyRules:selected.previousMode==='BUSY_NO_REPLY'&&selected.carrier==='T_MOBILE_US'?['##61#','##67#']:[]}:
      selected.mode==='BUSY_NO_REPLY'&&selected.carrier==='T_MOBILE_US'?{method:'DIAL',commands:['##61#','##67#']}:{method:'GET_SETUP_HELP'};
    }
   }
   await store.insertOne(row,{session});dispatch=immediate;return {...this.public(row),statusReceipt:this.receipt(row),replayed:false};
  });
  if(dispatch)setImmediate(()=>this.runOne(operationId).catch(()=>{})); // Durable worker also picks up interrupted requests.
  return response;
 }
 async status(id){const row=await this.db.collection('accountdeletions').findOne({accountId:id});return row?this.public(row):{status:'NOT_REQUESTED'};}
 async receiptStatus(token){let claim;try{claim=jwt.verify(token,this.identity.secret,{algorithms:['HS256']});}catch{throw fail('INVALID_DELETION_RECEIPT',401);}if(claim.purpose!=='DELETION_STATUS')throw fail('INVALID_DELETION_RECEIPT',401);const row=await this.db.collection('accountdeletions').findOne({_id:claim.deletionId});if(!row)throw fail('DELETION_NOT_FOUND',404);return this.public(row);}
 async step(row,kind){
  if(row.endAccessNow&&kind==='BILLING')return this.adapters.endIndependentBilling(row.accountId,row._id);
  if(row.endAccessNow&&kind==='GOOGLE'&&this.adapters.detachEngineeringCalendar)return this.adapters.detachEngineeringCalendar(row.accountId);
  if(kind==='RETAINED_DATA'){
   if(!this.retentionPolicy?.version||typeof this.retentionPolicy.apply!=='function')return {status:'WAITING',reasonCode:'DATA_RETENTION_POLICY_REQUIRED'};
   return this.retentionPolicy.apply({accountId:row.accountId,operationId:row._id,staffOnly:row.staffOnly});
  }
  if(kind==='MEMBERSHIPS'){const {Types}=this.identity.Barber.base;await this.db.collection('staffmemberships').updateMany({accountId:new Types.ObjectId(row.accountId)},{$set:{active:false},$inc:{revision:1}});return {status:'COMPLETE'};}
  if(kind==='PROVIDER_IDENTITIES'){
   const identities=await this.db.collection('accountidentities').find({accountId:row.accountId}).toArray();
   if(identities.some(i=>i.provider==='apple')){if(typeof this.adapters.revokeIdentity!=='function')return {status:'WAITING',reasonCode:'IDENTITY_REVOCATION_CONFIGURATION_REQUIRED'};for(const i of identities.filter(i=>i.provider==='apple')){const result=await this.adapters.revokeIdentity(i,{operationId:row._id});if(result.status!=='COMPLETE')return result;}}
   return {status:'COMPLETE'}; // durable identities deleted only after all cleanup succeeded
  }
  if(kind==='ACCOUNT'){
   return this.identity.transaction(async session=>{const b=row.endAccessNow?await this.identity.Barber.findById(row.accountId).session(session).lean():await this.identity.account(row.accountId,session);
    if(row.endAccessNow&&!b)return {status:'COMPLETE'};
    if(row.endAccessNow&&!b.accountDeletedAt)throw fail('ACCOUNT_CHANGED');
    await this.assertOwnership(b,session);
    if(!row.endAccessNow&&!row.staffOnly&&await hasOpenAppointments(this.db,row.accountId,this.now(),{session}))return {status:'WAITING',reasonCode:'FUTURE_OR_UNRESOLVED_APPOINTMENTS'};
    const fence=await this.identity.Barber.collection.updateOne({_id:b._id},{$inc:{authIdentityRevision:1}},{session});if(fence.matchedCount!==1)throw fail('ACCOUNT_CHANGED');
    await this.db.collection('accountidentities').deleteMany({accountId:row.accountId},{session});await this.db.collection('accountpreferences').deleteOne({accountId:row.accountId},{session});await this.identity.Barber.collection.deleteOne({_id:b._id},{session});return {status:'COMPLETE'};});
  }
  const fn=this.adapters[kind];if(typeof fn!=='function'){if(kind==='GOOGLE'&&!await this.db.collection('calendarconnections').countDocuments({accountId:row.accountId}))return {status:'COMPLETE'};return {status:'WAITING',reasonCode:kind+'_CLEANUP_CONFIGURATION_REQUIRED'};}
  return fn({accountId:row.accountId,operationId:row._id,idempotencyKey:'delete_'+row._id});
 }
 async runOne(id){
  const store=this.db.collection('accountdeletions');
  // Disposable intake produces recoverable requests, never executes cleanup.
  if(this.exitPolicy?.providerExecution===false){
   const row=await store.findOne({_id:id});return row?this.public(row):{status:'NOT_FOUND'};
  }
  // Interrupted effectful steps remain UNKNOWN; never blindly repeat them.
  await store.updateOne({_id:id,endAccessNow:true,status:'PROCESSING',leaseUntil:{$lte:this.now()}},{$set:{status:'WAITING',reasonCode:'CLEANUP_RETRY_PENDING'}});
  await store.updateMany({endAccessNow:{$ne:true},status:'PROCESSING',leaseUntil:{$lte:this.now()}},{$set:{status:'UNKNOWN',reasonCode:'CLEANUP_RESULT_RECONCILIATION_REQUIRED'}});
  let row=await store.findOne({_id:id});if(!row||!['PENDING','WAITING'].includes(row.status))return row?this.public(row):{status:'NOT_FOUND'};
  const token=randomUUID(),owned=await store.findOneAndUpdate({_id:id,status:row.status},{$set:{status:'PROCESSING',lease:token,leaseUntil:new Date(+this.now()+60000)}},{returnDocument:'after'});if(!owned)return {status:'BUSY'};row=owned;
  if(!row.endAccessNow&&!row.staffOnly&&await hasOpenAppointments(this.db,row.accountId,this.now())){
   await store.updateOne({_id:id,lease:token,status:'PROCESSING'},{$set:{status:'WAITING',reasonCode:'FUTURE_OR_UNRESOLVED_APPOINTMENTS'}});
   return this.public(await store.findOne({_id:id}));
  }
  for(const s of row.steps){if(s.status==='COMPLETE')continue;
   s.status='STARTED';await store.updateOne({_id:id,lease:token,status:'PROCESSING'},{$set:{steps:row.steps,leaseUntil:new Date(+this.now()+60000)}});
   let result;try{result=await this.step(row,s.kind);}catch(e){result={status:'UNKNOWN',reasonCode:/^[A-Z][A-Z0-9_]+$/.test(e.code||'')?e.code:'CLEANUP_RESULT_RECONCILIATION_REQUIRED'};}
   if(!['COMPLETE','WAITING','FAILED','UNKNOWN'].includes(result?.status))result={status:'UNKNOWN',reasonCode:'CLEANUP_RESULT_RECONCILIATION_REQUIRED'};
   if(row.endAccessNow&&['FAILED','UNKNOWN'].includes(result.status))result={status:'WAITING',reasonCode:result.reasonCode||'CLEANUP_RETRY_PENDING'};
   s.status=result.status;s.reasonCode=result.reasonCode||null;
   const terminal=result.status!=='COMPLETE';await store.updateOne({_id:id,lease:token,status:'PROCESSING'},{$set:{steps:row.steps,...(terminal?{status:result.status,reasonCode:s.reasonCode}:{})}});if(terminal)return this.public(await store.findOne({_id:id}));
  }
  await store.updateOne({_id:id,lease:token,status:'PROCESSING'},{$set:{status:'COMPLETED',completedAt:this.now(),reasonCode:null}});return this.public(await store.findOne({_id:id}));
 }
 async tick(){const rows=await this.db.collection('accountdeletions').find({steps:{$type:'array'},$or:[{status:{$in:['PENDING','WAITING']}},{endAccessNow:true,status:'PROCESSING',leaseUntil:{$lte:this.now()}}]}).sort({leaseUntil:1,createdAt:1}).limit(5).toArray();for(const row of rows)await this.runOne(row._id);}
}
