import {isProviderDatabase} from '../../services/hostedSignupScope.js';
import {protectedLines} from '../../services/phone/protectedLines.js';
import {scheduleJourneyRelease} from '../../services/phone/JourneyNumberRelease.js';
// C6 owns only its local rehearsal workspace. Keep receipts, provider ledgers and historical appointments.
export function c6DeletionOptions({db,Barber,stripeProvider,calendarService}){
 if(!isProviderDatabase(db.databaseName)||Barber.db.db!==db)throw Error('WRONG_C6_DATABASE');
 return {
  async endIndependentBilling(accountId,operationId){
   const owner=await Barber.findById(accountId).lean();
   if(owner?.productType!=='individual'||!owner.accountDeletedAt)throw Error('Deletion ownership changed');
   const accounts=db.collection('billingcommercialaccounts'),a=await accounts.findOne({businessId:accountId});
   const legacy=await db.collection('subscriptions').findOne({barber:owner._id,status:{$in:['active','trialing','past_due','unpaid','incomplete','paused']}});
   if([owner.stripeSubscriptionId,legacy?.stripeSubscriptionId].some(id=>id&&id!==a?.stripeSubscriptionId))
    return {status:'WAITING',reasonCode:'BILLING_BINDING_RECONCILIATION_REQUIRED'};
   if(!a?.stripeSubscriptionId){
    if(a?.status==='ACTIVATION_PENDING'||a?.scheduleId)return {status:'WAITING',reasonCode:'BILLING_BINDING_RECONCILIATION_REQUIRED'};
    return {status:'COMPLETE'};
   }
   const stripe=stripeProvider(),subId=a.stripeSubscriptionId;
   const bound=sub=>sub.id===subId&&sub.livemode===false&&sub.customer===a.stripeCustomerId&&sub.metadata?.barberId===accountId;
   const sub=await stripe.subscriptions.retrieve(subId);
   if(!bound(sub))return {status:'WAITING',reasonCode:'BILLING_BINDING_RECONCILIATION_REQUIRED'};
   if(sub.status!=='canceled'){
    if(sub.schedule){
     if(sub.schedule!==a.scheduleId)return {status:'WAITING',reasonCode:'BILLING_BINDING_RECONCILIATION_REQUIRED'};
     const schedule=await stripe.subscriptionSchedules.retrieve(sub.schedule);
     if(schedule.livemode!==false||schedule.subscription!==subId||schedule.customer!==sub.customer)
      return {status:'WAITING',reasonCode:'BILLING_BINDING_RECONCILIATION_REQUIRED'};
     await stripe.subscriptionSchedules.cancel(schedule.id,{invoice_now:false,prorate:false},{idempotencyKey:'delete-'+operationId});
    }else await stripe.subscriptions.cancel(subId,{invoice_now:false,prorate:false});
   }
   const ended=await stripe.subscriptions.retrieve(subId);
   if(!bound(ended)||ended.status!=='canceled'||!ended.ended_at)return {status:'WAITING',reasonCode:'BILLING_CANCELLATION_CONFIRMATION_PENDING'};
   await accounts.updateOne({_id:a._id,businessId:accountId,stripeSubscriptionId:subId},{$set:{status:'ENDED',serviceEndsAt:new Date(ended.ended_at*1000),cancellationState:'CONFIRMED',stopped:true}});
   return {status:'COMPLETE'};
  },
  async detachEngineeringCalendar(accountId){
   // C6 shares one engineering Google principal. Discard only this owner's local grant and sources.
   const rows=await db.collection('calendarconnections').find({accountId}).toArray();
   for(const row of rows){
    if(row.businessId!==accountId)return {status:'WAITING',reasonCode:'CALENDAR_BINDING_RECONCILIATION_REQUIRED'};
    await calendarService().disconnect(accountId,accountId,row._id,{revokeRemote:false});
   }
   return {status:'COMPLETE'};
  },
  async retiredBorrowedLine({accountId,assignment,owner}){
   if(owner?.numberStrategy==='forward_existing'&&assignment&&assignment.phoneNumber!==protectedLines().borrowedLine&&['assigned','retained'].includes(assignment.status)){
    const account=await db.collection('billingcommercialaccounts').findOne({businessId:accountId,status:'ENDED',phoneStrategy:'forward_existing'});
    const line=account?.journeyLine;
    if(!line||String(line.assignmentId)!==String(assignment._id)||String(assignment.barberId)!==accountId||
     line.providerSid!==assignment.providerSid||line.phoneNumber!==assignment.phoneNumber||owner.forwardToNumber!==line.phoneNumber||
     owner.forwardFromNumber!==line.publicNumber||line.borrowedTestLine)return false;
    const choice=await db.collection('journeynumberchoices').findOne({_id:accountId,forwardingInventoryKey:line.phoneNumber});
    if(!choice)return false;
    const hold=await scheduleJourneyRelease(db,account);
    return !!hold&&['SCHEDULED','RELEASE_PENDING'].includes(hold.state);
   }
   if(!assignment||assignment.status!=='retained')return false;
   const account=await db.collection('billingcommercialaccounts').findOne({businessId:accountId});
   const line=account?.journeyLine;
   if(!line?.borrowedTestLine||String(line.assignmentId)!==String(assignment._id)||
      line.phoneNumber!==assignment.phoneNumber||line.providerSid!==assignment.providerSid||
      [owner.inboundRoutingNumber,owner.twilioNumber,owner.assignedTwilioNumber,owner.forwardToNumber].some(n=>n&&n!==line.phoneNumber))return false;
   const receipt=await db.collection('c6loanreceipts').findOne({ownerId:accountId,number:line.phoneNumber,
    providerSid:line.providerSid,state:'RESTORED',endsAt:{$lte:new Date()},verifiedAt:{$lte:new Date()}},{sort:{endsAt:-1}});
   return !!receipt&&receipt.verifiedAt>=receipt.endsAt;
  },
  retentionPolicy:{version:'C6_WORKSPACE_CLOSEOUT_V1',async apply({accountId}){
   // Remove local access grants, devices, settings and setup selections. External appointments are preserved.
   for(const [name,query] of [
    ['accountauthchallenges',{accountId}],['accountreauthgrants',{accountId}],
    ['journeyvoicedevices',{ownerId:accountId}],['ownerpersonalcallrules',{_id:accountId}],
    ['journeycarrierlookups',{_id:accountId}],['journeynumberchoices',{_id:accountId,forwardingInventoryKey:{$exists:false}}],['bookingphaseadmissions',{_id:accountId}]
   ])await db.collection(name).deleteMany(query);
   return {status:'COMPLETE'};
  }}
 };
}
