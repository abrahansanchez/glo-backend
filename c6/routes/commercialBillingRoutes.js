import {commercialCodes,billingEntitled} from '../services/billing/CommercialPolicy.js';
import {createHash} from 'node:crypto';
import express from 'express';
import {mobileErrorBody} from '../services/mobileErrors.js';
export function commercialBillingRoutes({service,usage,authenticate,offers,reportForwardingOff,recoveryUrl}){
 const r=express.Router();r.use(authenticate);r.use(express.json({limit:'16kb',inflate:false}));
 const exact=(body,keys)=>body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).sort().join(',')===keys.sort().join(',');
 const run=fn=>async(req,res)=>{try{if(!req.user?._id)return res.status(401).json(mobileErrorBody('UNAUTHORIZED',req.get('Accept-Language')));return res.json({data:await fn(String(req.user._id),req)});}catch(e){const code=commercialCodes.has(e.code)?e.code:'BILLING_OPERATION_FAILED';return res.status(code==='OWNER_ACCOUNT_REQUIRED'?403:409).json(mobileErrorBody(code,req.get('Accept-Language')));}};
 const input=(q,keys)=>{if(!exact(q.body,keys))throw Object.assign(Error(),{code:'INVALID_ARGUMENTS'});return q.body;};
 if(offers)r.get('/offers',(q,res,next)=>q.query.contract!==undefined&&!['mobile-billing-v1','mobile-billing-v2'].includes(q.query.contract)?
  res.status(400).json({code:'UNSUPPORTED_BILLING_CONTRACT'}):next(),run((id,q)=>offers(id,q.query.contract)));
 r.post('/offer/accept',run((id,q)=>service.accept(id,input(q,service.sharedLaunchLedgerId?
  ['offerVersion','accepted','expectedLaunchTier']:['offerVersion','accepted']))));
 r.post('/payment-method/setup',run((id,q)=>{input(q,[]);return service.setup(id,q.get('Idempotency-Key'));}));
 r.post('/payment-method/confirm',run((id,q)=>service.confirmPayment(id,input(q,['setupIntentId']))));
 r.post('/subscription/activate',run((id,q)=>{input(q,[]);return service.activate(id,q.get('Idempotency-Key'));}));
 const withRecovery=data=>recoveryUrl?{...data,recoveryUrl}:data;
 r.post('/subscription/cancel',run(async(id,q)=>{input(q,[]);return withRecovery(await service.cancel(id,q.get('Idempotency-Key')));}));
 r.post('/answering/stop',run((id,q)=>{input(q,[]);return service.stop(id);}));
 r.get('/exit-review',run(id=>service.exitReview(id)));
 r.get('/exit-receipt',run(id=>service.exitReceipt(id)));
 r.get('/subscription/lifecycle',run(id=>service.status(id)));
 r.get('/operations/:kind',run(async(id,q)=>{const result=await service.operationStatus(id,q.params.kind,q.get('Idempotency-Key'));return q.params.kind==='cancel'?withRecovery(result):result;}));
 r.get('/notices',run(async id=>{await service.owner(id,false);return {items:await service.repository.db.collection('billingcommercialoutbox').find({businessId:id},{projection:{_id:0,kind:1,threshold:1,createdAt:1,status:1,inAppVisible:1,emailDelivered:1}}).sort({createdAt:-1,_id:-1}).limit(50).toArray(),scope:'CURRENT_BUSINESS',limit:50};}));
 r.get('/offboarding',run(async id=>{await service.owner(id,false);const a=await service.repository.require(id);if(a.offboarding?.operationId&&a.journeyLine){
  const row=await service.repository.appDb.collection('journeynumberreleases').findOne({_id:a.offboarding.operationId,businessId:id,assignmentId:a.journeyLine.assignmentId,providerSid:a.journeyLine.providerSid});
  if(row)return {...a.offboarding,state:row.status,reason:row.reason||null,checkedAt:row.checkedAt||null};
 }return a.offboarding||{state:'NOT_STARTED'};}));
 r.post('/offboarding/owner-confirmation',run(async(id,q)=>{const body=input(q,reportForwardingOff?['forwardingDisabled','expectedRevision']:['forwardingDisabled']);if(body.forwardingDisabled!==true)throw Object.assign(Error(),{code:'EXPLICIT_CONFIRMATION_REQUIRED'});await service.owner(id,false);
  if(reportForwardingOff)return reportForwardingOff(id,body.expectedRevision);
  const result=await service.repository.db.collection('billingcommercialaccounts').updateOne({businessId:id,'offboarding.action':'DISABLE_CARRIER_FORWARDING','offboarding.ownerConfirmed':{$ne:true}},{$set:{'offboarding.ownerConfirmed':true,'offboarding.ownerConfirmedAt':service.now()}});if(result.matchedCount!==1&&!await service.repository.db.collection('billingcommercialaccounts').findOne({businessId:id,'offboarding.action':'DISABLE_CARRIER_FORWARDING','offboarding.ownerConfirmed':true}))throw Object.assign(Error(),{code:'OFFBOARDING_NOT_AVAILABLE'});return {ownerConfirmed:true,carrierVerifiedDisabled:false,releaseAuthorized:false};}));
 r.get('/usage/topups',run(async(id,q)=>{
  await service.owner(id,false);
  const key=q.get('Idempotency-Key');
  if(!/^[A-Za-z0-9_-]{16,128}$/.test(key||''))throw Object.assign(Error(),{code:'IDEMPOTENCY_KEY_REQUIRED'});
  const orderId=createHash('sha256').update(id+':'+key).digest('hex');
  const order=await service.repository.db.collection('billingusageevents').findOne({_id:'packorder:'+orderId,businessId:id,kind:'PACK_ORDER'});
  return {status:!order?'NOT_STARTED':order.status==='FULFILLED'?'PAYMENT_CONFIRMED':'PAYMENT_PENDING'};
 }));
 r.post('/usage/topups',run(async(id,q)=>{const body=input(q,['pack','confirmed']);if(body.pack!=='AI_100_MINUTES'||body.confirmed!==true)throw Object.assign(Error(),{code:'EXPLICIT_PURCHASE_CONFIRMATION_REQUIRED'});service.sales();const b=await service.owner(id),a=await service.repository.require(id);if(!billingEntitled(a,service.now())||a.debt||a.status!=='ACTIVE')throw Object.assign(Error(),{code:'ACTIVE_SUBSCRIPTION_REQUIRED'});const key=q.get('Idempotency-Key');return service.command(b,key,'commercial.topup',{pack:body.pack},async()=>{const orderId=createHash('sha256').update(String(b._id)+':'+key).digest('hex');const orders=service.repository.db.collection('billingusageevents');const inserted=await orders.updateOne({_id:'packorder:'+orderId},{$setOnInsert:{businessId:id,status:'PENDING',kind:'PACK_ORDER'}},{upsert:true});if(inserted.upsertedCount!==1){const old=await orders.findOne({_id:'packorder:'+orderId});if(old?.status==='FULFILLED')return {status:'PAYMENT_CONFIRMED',paymentIntentId:old.paymentIntentId};throw Object.assign(Error(),{code:'BILLING_RECONCILIATION_REQUIRED'});}return service.payment.topup(b,a,key);});}));
 r.use((error,_q,res,_next)=>res.status(error?.type==='entity.too.large'?413:400).json({code:'INVALID_REQUEST'}));
 return r;
}
