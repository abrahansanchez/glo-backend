// Composition over existing authorities. Merely constructing these adapters never
// contacts a provider. Worker activation still requires an approved retention policy.
export function createAccountDeletionAdapters({identity,app,providerCredentials,retiredBorrowedLine,endIndependentBilling,detachEngineeringCalendar}){
 const db=identity.db,wait=reasonCode=>({status:'WAITING',reasonCode});
 return {
  endIndependentBilling,detachEngineeringCalendar,
  BILLING:async({accountId,idempotencyKey})=>{
   const b=await identity.account(accountId),billing=app.locals.commercialBilling?.service;
   const legacy=await db.collection('subscriptions').findOne({barber:b._id,status:{$in:['active','trialing','past_due','incomplete','unpaid','paused']}});
   if(!billing)return b.stripeSubscriptionId||legacy?.stripeSubscriptionId?wait('LEGACY_BILLING_CLEANUP_REQUIRED'):{status:'COMPLETE'};
   const a=await billing.repository.account(accountId);
   if(!a)return b.stripeSubscriptionId||legacy?.stripeSubscriptionId?wait('LEGACY_BILLING_CLEANUP_REQUIRED'):{status:'COMPLETE'};
   if(legacy?.stripeSubscriptionId&&legacy.stripeSubscriptionId!==a.stripeSubscriptionId)return wait('BILLING_BINDING_RECONCILIATION_REQUIRED');
   if(a.status==='ENDED')return !a.stripeSubscriptionId||a.serviceEndsAt&&+new Date(a.serviceEndsAt)<=+billing.now()?{status:'COMPLETE'}:wait('BILLING_END_NOT_CONFIRMED');
   if(a.cancelAtPeriodEnd===true)return wait('BILLING_END_NOT_CONFIRMED');
   const result=await billing.cancel(accountId,idempotencyKey);
   return result.status==='ENDED'?{status:'COMPLETE'}:wait('BILLING_CANCELLATION_CONFIRMATION_PENDING');
  },
  GOOGLE:async({accountId,operationId})=>{
   const service=app.locals.googleCalendar?.service;
   const rows=await db.collection('calendarconnections').find({accountId}).toArray();if(!rows.length)return {status:'COMPLETE'};
   if(!service||service.provider?.enabled!==true)return wait('CALENDAR_REVOCATION_CONFIGURATION_REQUIRED');
   for(const row of rows){
    const _id=operationId+':google:'+row._id,store=db.collection('accountdeletionprovidereffects'),old=await store.findOne({_id});
    if(old?.status==='COMPLETE')continue;if(old)return {status:'UNKNOWN',reasonCode:'CALENDAR_REVOCATION_RECONCILIATION_REQUIRED'};
    if(!row.tokenEnvelope)return {status:'UNKNOWN',reasonCode:'CALENDAR_REVOCATION_EVIDENCE_REQUIRED'};
    // Google revocation can affect a principal's other grants to the same app.
    // Compare only verified identity metadata internally; never return it or
    // inspect calendar event contents. Unknown/shared scope requires review.
    const others=await db.collection('calendarconnections').find({accountId:{$ne:accountId},status:'CONNECTED',tokenEnvelope:{$exists:true}}).limit(101).toArray();
    if(others.length>100)return wait('GOOGLE_REVOCATION_SCOPE_REVIEW_REQUIRED');
    if(others.length){let subject;try{const tokens=service.vault.open(row.tokenEnvelope,`connection:${row.businessId}:${row._id}`);if(tokens.principal?.verified===true)subject=tokens.principal.subject;}catch{}if(!subject)return wait('GOOGLE_REVOCATION_SCOPE_REVIEW_REQUIRED');for(const other of others){let principal;try{principal=service.vault.open(other.tokenEnvelope,`connection:${other.businessId}:${other._id}`).principal;}catch{}if(!principal?.verified||!principal.subject)return wait('GOOGLE_REVOCATION_SCOPE_REVIEW_REQUIRED');if(principal.subject===subject)return wait('GOOGLE_SHARED_GRANT_REVIEW_REQUIRED');}}
    // Preserve recoverable encrypted material in the same DB and same key context
    // before the existing disconnect path invalidates the live credential.
    await store.insertOne({_id,status:'UNKNOWN',accountId,connectionId:row._id,businessId:row.businessId,tokenEnvelope:row.tokenEnvelope});
    const result=await service.disconnect(accountId,row.businessId,row._id);
    if(result.remoteRevocation!=='REQUEST_ACCEPTED')return {status:'UNKNOWN',reasonCode:'CALENDAR_REVOCATION_RECONCILIATION_REQUIRED'};
    await store.updateOne({_id},{$set:{status:'COMPLETE'},$unset:{tokenEnvelope:1}});
   }return {status:'COMPLETE'};
  },
  PHONE_HOLD:async({accountId})=>{
   const id=new identity.Barber.base.Types.ObjectId(accountId),assignment=await db.collection('phonenumberassignments').findOne({barberId:id,role:'inbound_routing'}),b=await identity.Barber.findById(id).lean();
   // The documented 30-day review target is not permission to release or silently
   // strand forwarded calls. Final deletion requires an approved retained-number
   // fallback/operator policy, independently of the earlier billing cancellation.
   if(retiredBorrowedLine&&await retiredBorrowedLine({accountId,assignment,owner:b}))return {status:'COMPLETE'};
   return assignment||[b.inboundRoutingNumber,b.forwardToNumber,b.twilioNumber,b.assignedTwilioNumber].some(Boolean)?wait('RETAINED_NUMBER_FALLBACK_POLICY_REQUIRED'):{status:'COMPLETE'};
  },
  revokeIdentity:async(row,{operationId})=>{
   if(!providerCredentials)return wait('APPLE_REVOCATION_CONFIGURATION_REQUIRED');
   const _id=operationId+':identity:'+row._id,store=db.collection('accountdeletionprovidereffects'),old=await store.findOne({_id});
   if(old?.status==='COMPLETE')return {status:'COMPLETE'};if(old&&!endIndependentBilling)return {status:'UNKNOWN',reasonCode:'IDENTITY_REVOCATION_RECONCILIATION_REQUIRED'};
   if(!old)await store.insertOne({_id,status:'UNKNOWN',accountId:row.accountId,credentials:row.credentials});await providerCredentials.revoke(row.credentials);await store.updateOne({_id},{$set:{status:'COMPLETE'},$unset:{credentials:1}});return {status:'COMPLETE'};
  }
 };
}
