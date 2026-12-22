import {commercialOffer,OFFER_VERSION} from './CommercialPolicy.js';

export function assertStripeTestSecret(key){
 if(typeof key!=='string'||!/^(sk|rk)_test_[a-z\d]+$/i.test(key)||! /^(sk|rk)_test_/.test(key))throw Error('STRIPE_TEST_SECRET_REQUIRED');
}
export async function inspectStripeSandbox({secretKey,makeProvider,publishableKey,prices={}}){
 assertStripeTestSecret(secretKey);
 const provider=makeProvider(secretKey),controls={timeout:8000,maxNetworkRetries:0};
 const page=await provider.prices.list({active:true,type:'recurring',currency:'usd',limit:100},controls);
 if(!Array.isArray(page.data)||page.data.some(p=>p.livemode!==false))throw Error('STRIPE_SANDBOX_CATALOGUE_NOT_VERIFIED');
 const offerChecks=[];
 for(const product of ['individual','shop']){
  const offer=commercialOffer(product);
  for(const kind of ['intro','standard']){
   const amount=offer[kind].unitAmount,match=p=>p?.livemode===false&&p.active===true&&p.currency==='usd'&&p.type==='recurring'&&p.unit_amount===amount&&p.recurring?.interval==='month'&&p.recurring.interval_count===1&&p.recurring.usage_type==='licensed';
   const configured=prices[product]?.[kind];
   if(configured&&!/^price_[A-Za-z0-9]+$/.test(configured))throw Error('STRIPE_PRICE_IDENTIFIER_INVALID');
   offerChecks.push({product,kind,amount,matchingCatalogueCount:page.data.filter(match).length,configured:!!configured,configuredTestPriceMatches:configured?match(await provider.prices.retrieve(configured,controls)):false});
  }
 }
 return {mode:'STRIPE_TEST_READ_ONLY',offerVersion:OFFER_VERSION,catalogueComplete:page.has_more===false,publishableTestKeyConfigured:/^pk_test_[a-z\d]+$/i.test(publishableKey||''),offerChecks};
}
