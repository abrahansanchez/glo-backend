import {OFFER_VERSION,isCommercialOfferVersion,commercialError as fail} from './CommercialPolicy.js';
import {ownerPaused} from '../phone/AnsweringControl.js';
export class CommercialUsage{
 constructor({repository,now=()=>new Date(),usable,maxCallSeconds,minimumCallSeconds=maxCallSeconds,reserveCompletionSecond=false}){Object.assign(this,{repository,now,usable,maxCallSeconds,minimumCallSeconds,reserveCompletionSecond});if(!Number.isInteger(minimumCallSeconds)||minimumCallSeconds<30||minimumCallSeconds>maxCallSeconds)throw fail('CALL_BOUND_REQUIRED');if(!Number.isInteger(maxCallSeconds)||maxCallSeconds<30||maxCallSeconds>600)throw fail('CALL_BOUND_REQUIRED');}
 async reserve(businessId,callId){if(!/^CA[a-f0-9]{32}$/.test(callId||''))throw fail('CALL_BINDING_REQUIRED');return this.repository.transaction(async({session,accounts,calls})=>{const old=await calls.findOne({_id:callId},{session});if(old){if(old.businessId!==businessId)throw fail('CALL_BINDING_MISMATCH');return {allowed:false,reasonCode:'CALL_ALREADY_RESERVED'};}
 const a=await accounts.findOne({businessId},{session});if(ownerPaused(a))throw fail('ANSWERING_OWNER_PAUSED');if(!a||!this.usable(a)||a.debt)throw fail('AI_SERVICE_UNAVAILABLE');
 const packs=(a.packs||[]).filter(p=>+new Date(p.expiresAt)>+this.now()&&p.remaining>0&&a.status==='ACTIVE').sort((x,y)=>+new Date(x.expiresAt)-+new Date(y.expiresAt));
 const balance=a.includedRemaining+packs.reduce((n,p)=>n+p.remaining,0),remaining=Math.floor((+new Date(a.serviceEndsAt)-+this.now())/1000);
 // Twilio caps connected seconds; Retell reports millisecond precision through teardown.
 const completion=this.reserveCompletionSecond?1:0;
 const seconds=Math.min(balance,this.maxCallSeconds+completion,remaining);
 if(seconds<this.minimumCallSeconds)throw fail(balance<=0?'AI_ALLOWANCE_EXHAUSTED':'AI_CAPACITY_INSUFFICIENT_FOR_BOUNDED_CALL');
 let need=seconds;const funding=[];const included=Math.min(need,a.includedRemaining);a.includedRemaining-=included;need-=included;if(included)funding.push({kind:'INCLUDED',seconds:included,period:a.paidPeriodStart??'TRIAL'});
 for(const p of packs){const n=Math.min(need,p.remaining);p.remaining-=n;need-=n;const original=a.packs.find(x=>x.id===p.id);original.remaining=p.remaining;if(n)funding.push({kind:'PACK',id:p.id,seconds:n});if(!need)break;}
 a.reserved+=seconds;await accounts.replaceOne({_id:a._id},a,{session});await calls.insertOne({_id:callId,businessId,status:'RESERVED',seconds,funding,reservedAt:this.now()},{session});return {allowed:true,seconds:this.reserveCompletionSecond?Math.floor(seconds)-completion:seconds,completionAllowanceIncluded:true};});}
 async settle({businessId,callId,providerCallId,connectedStartMs,connectedEndMs,providerCost=null}){
 if(!/^[A-Za-z0-9_-]{1,128}$/.test(providerCallId||'')||!Number.isSafeInteger(connectedStartMs)||!Number.isSafeInteger(connectedEndMs)||connectedEndMs<connectedStartMs)throw fail('USAGE_FACTS_REQUIRED');
 const seconds=(connectedEndMs-connectedStartMs)/1000;if(seconds>86400)throw fail('USAGE_FACTS_REQUIRED');
 return this.repository.transaction(async({session,accounts,calls,events,outbox})=>{
 const r=await calls.findOne({_id:callId},{session});if(!r||r.businessId!==businessId)throw fail('CALL_BINDING_MISMATCH');if(r.status==='SETTLED'){if(r.providerCallId!==providerCallId||r.actualSeconds!==seconds)throw fail('USAGE_RECONCILIATION_REQUIRED');return {replayed:true};}
 if(await events.findOne({_id:'retell:'+providerCallId},{session}))throw fail('USAGE_PROVIDER_DUPLICATE');
 const a=await accounts.findOne({businessId},{session});let used=seconds;
 for(const f of r.funding){const consumed=Math.min(used,f.seconds);used-=consumed;const unused=f.seconds-consumed;if(f.kind==='INCLUDED'&&f.period===(a.paidPeriodStart??'TRIAL'))a.includedRemaining+=unused;else if(f.kind==='PACK'){const p=a.packs.find(x=>x.id===f.id);if(p&&!p.revoked&&+new Date(p.expiresAt)>+this.now())p.remaining+=unused;}}
 a.reserved-=r.seconds;if(used)a.debt+=used;
 const totalUsed=(a.periodAllowance||0)-a.includedRemaining-a.reserved;
 const period=a.paidPeriodStart??'TRIAL';
 for(const threshold of [75,90,100]){
  if(totalUsed<(a.periodAllowance||1)*threshold/100)continue;
  const _id=`usage:${businessId}:${period}:${threshold}`,createdAt=this.now();
  const notice=await outbox.updateOne({_id},{$setOnInsert:{businessId,kind:'USAGE_THRESHOLD',threshold,channels:['EMAIL','IN_APP'],status:'PENDING',createdAt}},{session,upsert:true});
  if(notice.upsertedCount&&process.env.GLO_OWNER_APPOINTMENT_PUSH_ENABLED==='true'){
   await this.repository.appDb.collection('ownerpushoutbox').updateOne({_id},{$setOnInsert:{accountId:businessId,kind:'USAGE_THRESHOLD',period,
    threshold,status:'PENDING',attempts:0,createdAt,nextAttemptAt:createdAt}},{session,upsert:true});
  }
 }
 const cost=providerCost&&Number.isSafeInteger(providerCost.combinedCostCents)&&providerCost.combinedCostCents>=0?{combinedCostCents:providerCost.combinedCostCents}:null;
 await events.insertOne({_id:'retell:'+providerCallId,businessId,callId,providerCallId,connectedStartMs,connectedEndMs,actualSeconds:seconds,providerCost:cost,providerCostReported:!!cost,billedCostReconciled:false},{session});await calls.updateOne({_id:callId},{$set:{status:'SETTLED',providerCallId,actualSeconds:seconds}},{session});await accounts.replaceOne({_id:a._id},a,{session});return {replayed:false,actualSeconds:seconds,debtSeconds:a.debt};});}
 async reconcileWalkthroughMillisecond({businessId,callId,providerCallId,connectedStartMs,connectedEndMs}){
  if(this.repository.db.databaseName!=='glo_customer_walkthrough_iphone'||!/^[a-f0-9]{24}$/.test(businessId)||!/^CA[a-f0-9]{32}$/.test(callId)||!/^call_[a-zA-Z0-9_-]+$/.test(providerCallId)||!Number.isSafeInteger(connectedStartMs)||!Number.isSafeInteger(connectedEndMs)||connectedEndMs-connectedStartMs!==120001)throw fail('WALKTHROUGH_USAGE_RECONCILIATION_NOT_ALLOWED');
  return this.repository.transaction(async({session,accounts,calls,events})=>{
   const key='walkthrough-cap-reconcile:'+providerCallId,scope={businessId,callId,providerCallId};
   if(await events.findOne({_id:key,...scope},{session}))return {replayed:true,secondsReconciled:0.001};
   const r=await calls.findOne({_id:callId,businessId,providerCallId,status:'SETTLED',seconds:120,actualSeconds:120.001},{session});
   const evidence=await events.findOne({_id:'retell:'+providerCallId,...scope,connectedStartMs,connectedEndMs,actualSeconds:120.001},{session});
   const a=await accounts.findOne({businessId,status:'TRIALING',reserved:0},{session});
   if(!r||!evidence||!a||Math.abs(a.debt-0.001)>1e-12||a.includedRemaining<0.001||!Array.isArray(r.funding)||r.funding.length!==1||r.funding[0].kind!=='INCLUDED'||r.funding[0].period!=='TRIAL'||r.funding[0].seconds!==120)throw fail('WALKTHROUGH_USAGE_RECONCILIATION_NOT_PROVEN');
   const debt=a.debt;
   const write=await accounts.updateOne({_id:a._id,debt,reserved:0},{$inc:{includedRemaining:-debt},$set:{debt:0}},{session});
   if(write.matchedCount!==1)throw fail('WALKTHROUGH_USAGE_RECONCILIATION_NOT_PROVEN');
   await events.insertOne({_id:key,...scope,kind:'WALKTHROUGH_CAP_OVERFLOW_FUNDED',seconds:debt,period:'TRIAL',createdAt:this.now()},{session});
   return {replayed:false,secondsReconciled:0.001};
  });
 }
 async paidPack(event){const p=event.data?.object;if(event.type!=='payment_intent.succeeded'||p?.metadata?.creditPack!=='AI_100_MINUTES'||!isCommercialOfferVersion(p?.metadata?.commercialOffer))return false;if(!/^pi_[A-Za-z0-9]+$/.test(p.id||'')||!Number.isInteger(event.created))throw fail('PAYMENT_BINDING_MISMATCH');return this.repository.transaction(async({session,accounts,events})=>{
 if(await events.findOne({_id:'pack:'+p.id},{session}))return true;const a=await accounts.findOne({businessId:p.metadata.barberId},{session});if(!a||p.metadata.commercialOffer!==a.terms.version||p.customer!==a.payment?.customer||p.amount_received!==3500||p.currency!=='usd'||p.status!=='succeeded')throw fail('PAYMENT_BINDING_MISMATCH');
 const order=await events.findOne({_id:'packorder:'+p.metadata.purchaseKey,businessId:a.businessId,status:'PENDING'},{session});if(!order)throw fail('PURCHASE_AUTHORIZATION_REQUIRED');await events.updateOne({_id:order._id,status:'PENDING'},{$set:{status:'FULFILLED',paymentIntentId:p.id}},{session});
 const start=new Date(event.created*1000);a.packs.push({id:p.id,seconds:6000,remaining:6000,purchasedAt:start,expiresAt:new Date(+start+90*86400000)});await events.insertOne({_id:'pack:'+p.id,businessId:a.businessId,kind:'PAID_PACK'},{session});await accounts.replaceOne({_id:a._id},a,{session});return true;});}
 async reversePack({paymentIntentId,reversalId}){return this.repository.transaction(async({session,accounts,events})=>{if(await events.findOne({_id:'reverse:'+reversalId},{session}))return {replayed:true};const a=await accounts.findOne({'packs.id':paymentIntentId},{session});if(!a)throw fail('PACK_NOT_FOUND');const p=a.packs.find(x=>x.id===paymentIntentId);if(p.revoked)return {replayed:true};a.debt+=p.seconds-p.remaining;p.remaining=0;p.revoked=true;await accounts.replaceOne({_id:a._id},a,{session});await events.insertOne({_id:'reverse:'+reversalId,businessId:a.businessId,kind:'PACK_REVERSAL'},{session});return {replayed:false,debtSeconds:a.debt};});}
 async reversalEvent(event){const c=event.data?.object;if(event.type!=='charge.refunded'||typeof c?.payment_intent!=='string'||!/^pi_[A-Za-z0-9]+$/.test(c.payment_intent))return false;const a=await this.repository.db.collection('billingcommercialaccounts').findOne({'packs.id':c.payment_intent});if(!a)return false;
 if(c.amount!==3500||c.amount_refunded!==3500||c.currency!=='usd'){await this.repository.db.collection('billingcommercialaccounts').updateOne({_id:a._id},{$set:{reconciliationRequired:true,reconciliationReason:'PARTIAL_PACK_REVERSAL'}});return true;}
 await this.reversePack({paymentIntentId:c.payment_intent,reversalId:event.id});return true;}

}
