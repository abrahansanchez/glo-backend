import express from 'express';
import {assertStripeTestSecret} from '../services/billing/StripeSandboxPreflight.js';

const supported=new Set(['customer.subscription.created','customer.subscription.updated','customer.subscription.deleted','invoice.paid','invoice.payment_failed','invoice.payment_action_required']);

// Dedicated acceptance only. Never fall through into subscription legacy handlers.
export function stripeSandboxAcceptanceWebhook({secretKey,signingSecret,webhooks,fixtureAllows,service,usage,reportVerified,apiVersion='2023-10-16'}){
 assertStripeTestSecret(secretKey);
 if(!/^whsec_[a-z\d_]+$/i.test(signingSecret||'')||typeof fixtureAllows!=='function')throw Error('STRIPE_TEST_WEBHOOK_CONFIGURATION_REQUIRED');
 const router=express.Router();
 router.post('/',express.raw({type:'application/json',limit:'256kb',inflate:false}),async(req,res)=>{
  let event;
  try{if(!Buffer.isBuffer(req.body))throw Error();event=webhooks.constructEvent(req.body,req.get('Stripe-Signature'),signingSecret);}catch{return res.status(400).json({code:'STRIPE_SIGNATURE_REJECTED'});}
  if(reportVerified)res.once('finish',()=>reportVerified(event,res.statusCode));
  if(event.livemode!==false||event.data?.object?.livemode!==false||event.api_version!==apiVersion)return res.status(400).json({code:'STRIPE_TEST_EVENT_REQUIRED'});
  const pack=usage&&['payment_intent.succeeded','charge.refunded'].includes(event.type)&&event.data.object.metadata?.creditPack==='AI_100_MINUTES';
  if(!supported.has(event.type)&&!pack)return res.json({received:true,ignored:true});
  try{
   const binding=await fixtureAllows(event);
   if(binding==='OTHER_SANDBOX_OWNER')return res.json({received:true,ignored:true});
   if(binding!==true)return pack?res.json({received:true,ignored:true}):res.status(403).json({code:'STRIPE_TEST_FIXTURE_REQUIRED'});
   if(pack){
    const applied=event.type==='charge.refunded'?await usage.reversalEvent(event):await usage.paidPack(event);
    return applied?res.json({received:true}):res.status(503).json({code:'STRIPE_TEST_BINDING_PENDING'});
   }
   const handler=event.type.startsWith('customer.subscription.')?'subscriptionEvent':event.type==='invoice.paid'?'invoicePaid':'invoiceIssue';
   if(!await service[handler](event))return res.status(503).json({code:'STRIPE_TEST_BINDING_PENDING'});
   return res.json({received:true});
  }catch{return res.status(503).json({code:'STRIPE_TEST_RECONCILIATION_REQUIRED'});}
 });
 return router;
}
