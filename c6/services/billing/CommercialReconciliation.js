import {commercialError as fail} from './CommercialPolicy.js';
// Explicit bounded maintenance. Reads actual provider state; never fabricates webhook events,
// retries subscription creation or replenishes launch/budget/usage balances.
export async function reconcileCommercial({service,provider,enabled=false,limit=20,businessId,readOnlyRenewalReconciliation=false}){
 if(!enabled)return {processed:0,dispatch:'DISABLED'};
 if(!Number.isInteger(limit)||limit<1||limit>100)throw fail('INVALID_LIMIT');
 const controls={maxNetworkRetries:0,timeout:10000};let processed=0,unknown=0;
 const rows=await service.repository.db.collection('billingcommercialaccounts').find({...(businessId?{businessId}:{}),$or:[{status:'ACTIVATION_PENDING'},{status:'RECOVERY'},{cancellationState:'PENDING'},{reconciliationRequired:true},{status:{$in:['TRIALING','ACTIVE']},serviceEndsAt:{$lte:service.now()}}]}).sort({_id:1}).limit(limit).toArray();
 for(const a of rows){try{
 let sub;
 if(a.stripeSubscriptionId)sub=await provider.subscriptions.retrieve(a.stripeSubscriptionId,controls);
 else if(a.status==='ACTIVATION_PENDING'&&a.stripeCustomerId){const list=await provider.subscriptions.list({customer:a.stripeCustomerId,status:'all',limit:100},controls);if(list.has_more)throw fail('RECONCILIATION_PAGE_LIMIT');const matches=list.data.filter(s=>s.metadata?.commercialBinding===a.activationBinding&&s.metadata?.commercialOffer===a.terms.version&&s.metadata?.barberId===a.businessId);if(matches.length!==1)throw fail('BILLING_RECONCILIATION_REQUIRED');sub=matches[0];}
 if(!sub)throw fail('BILLING_RECONCILIATION_REQUIRED');
 if(sub.customer!==a.stripeCustomerId||sub.metadata?.commercialBinding!==a.activationBinding)throw fail('PROVIDER_BINDING_MISMATCH');
 if(a.cancellationState==='PENDING'&&!sub.cancel_at_period_end&&!sub.cancel_at&&sub.status!=='canceled'&&!readOnlyRenewalReconciliation){
  await service.command({_id:a.businessId},'reconcile_cancel_'+a._id,'commercial.reconcileCancellation',{subscriptionId:sub.id},async()=>{await service.payment.cancel(a);return {cancellationRequested:true,subscriptionId:sub.id};});sub=await provider.subscriptions.retrieve(sub.id,controls);
 }
 if(a.recoveryEndsAt&&+new Date(a.recoveryEndsAt)<=+service.now()&&['past_due','unpaid','incomplete'].includes(sub.status)){
 // Stop the schedule before another billing cycle can consume an intro period unpaid.
 await service.command({_id:a.businessId},'end_recovery_'+a._id,'commercial.endRecovery',{subscriptionId:sub.id},async()=>{await provider.subscriptions.cancel(sub.id,{prorate:false,invoice_now:false},{...controls,idempotencyKey:'commercial-end-'+a._id});return {endRequested:true,subscriptionId:sub.id};});sub=await provider.subscriptions.retrieve(sub.id,controls);
 }
 await service.observeSubscription(sub);
 if(readOnlyRenewalReconciliation&&a.cancellationState==='PENDING'&&sub.status!=='canceled'&&
    !sub.cancel_at_period_end&&!(Number.isInteger(sub.cancel_at)&&sub.cancel_at===sub.current_period_end)){
  const scheduleId=typeof sub.schedule==='string'?sub.schedule:sub.schedule?.id;
  const schedule=scheduleId&&(!a.scheduleId||a.scheduleId===scheduleId)?
   await provider.subscriptionSchedules.retrieve(scheduleId,controls):null;
  if(!schedule||!await service.observeScheduledCancellation(sub,schedule))
   throw fail('BILLING_RECONCILIATION_REQUIRED');
 }
 const invoices=await provider.invoices.list({subscription:sub.id,status:'paid',limit:100},controls);if(invoices.has_more)throw fail('RECONCILIATION_PAGE_LIMIT');
 const paid=invoices.data.filter(i=>i.status==='paid').sort((a,b)=>(a.lines?.data?.[0]?.period?.start||0)-(b.lines?.data?.[0]?.period?.start||0));for(const invoice of paid)await service.observePaidInvoice(invoice);
 processed++;
 }catch{unknown++;await service.repository.db.collection('billingcommercialoutbox').updateOne({_id:'reconcile:'+a._id},{$setOnInsert:{businessId:a.businessId,kind:'BILLING_RECONCILIATION_REQUIRED',channels:['EMAIL','IN_APP'],status:'PENDING',createdAt:service.now()}},{upsert:true});}}
 const holds=await service.expireReservations({businessId}),paused=await service.abandonPreactivation({businessId}),ended=await service.settleEnded({businessId});return {processed,unknown,...holds,...paused,...ended};
}
