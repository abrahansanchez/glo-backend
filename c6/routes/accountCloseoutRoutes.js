import express from 'express';import {accountErrorBody} from '../services/security/AccountErrors.js';import {identityError as fail} from '../services/security/ProviderIdentity.js';
export function accountCloseoutRoutes({identity,deletion,authenticate}){
 const account=express.Router(),auth=express.Router(),limits=new Map();
 const privateResponse=(_q,r,n)=>{r.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});n();};account.use(privateResponse);auth.use(privateResponse);
 const bounded=(req,res,next)=>{const now=Date.now(),key=String(req.ip)+':'+(req.user?._id||'public');let item=limits.get(key);if(!item||item.until<now){item={count:0,until:now+60000};if(limits.size>10000)limits.clear();limits.set(key,item);}if(++item.count>30)return res.status(429).json(accountErrorBody('TOO_MANY_REQUESTS',req.get('Accept-Language')));next();};
 const wrap=fn=>async(q,r)=>{try{return r.json({data:await fn(q)});}catch(e){const code=/^[A-Z][A-Z0-9_]+$/.test(e.code||'')?e.code:e.code===11000?'ACCOUNT_LINK_REQUIRED':'ACCOUNT_OPERATION_FAILED';const response=accountErrorBody(code,q.get('Accept-Language'));
  if(code==='VERIFIED_EMAIL_REQUIRED'&&['APPLE_EMAIL_MISSING','APPLE_EMAIL_VERIFICATION_MISSING_OR_FALSE','APPLE_EMAIL_INVALID'].includes(e.diagnosticCode))response.diagnosticCode=e.diagnosticCode;
  return r.status(e.status||409).json(response);}};
 const body=(q,keys)=>{if(!q.body||typeof q.body!=='object'||Array.isArray(q.body)||Object.keys(q.body).some(k=>!keys.includes(k)))throw fail('INVALID_REQUEST',400);if(JSON.stringify(q.body).length>24576)throw fail('INVALID_REQUEST',413);return q.body;};
 const id=q=>String(q.user._id);account.use(authenticate,bounded,express.json({limit:'24kb'}));auth.use(bounded,express.json({limit:'24kb'}));
 account.get('/',wrap(q=>identity.profile(id(q))));account.put('/profile',wrap(q=>identity.profile(id(q),body(q,['name','expectedRevision']))));
 account.put('/contact',wrap(q=>identity.contact(id(q),body(q,['phone','expectedRevision']))));
 account.get('/preferences',wrap(q=>identity.preferences(id(q))));account.put('/preferences',wrap(q=>identity.preferences(id(q),body(q,['uiLanguage','ownerPush']))));
 account.get('/notifications',wrap(q=>identity.notificationStatus(id(q),q.app.locals.notificationRuntime)));
 account.post('/reauthenticate',wrap(q=>identity.passwordReauth(id(q),body(q,['password','purpose']))));
 account.get('/identities',wrap(q=>identity.methods(id(q))));
 account.post('/identities/:provider/challenge',wrap(q=>identity.challenge(q.params.provider,{...body(q,['purpose','reauthToken','reauthPurpose']),accountId:id(q)})));
 account.delete('/identities/:provider',wrap(q=>identity.unlink(id(q),q.params.provider,body(q,['reauthToken']))));
 account.post('/sign-out',wrap(q=>{body(q,[]);return identity.signOut(id(q));}));
 account.post('/deletion',wrap(q=>deletion.request(id(q),body(q,['reauthToken','confirmed']),q.get('Idempotency-Key'))));account.get('/deletion',wrap(q=>deletion.status(id(q))));
 auth.post('/providers/:provider/challenge',wrap(q=>{body(q,[]);return identity.challenge(q.params.provider);}));
 auth.get('/providers',wrap(()=>({providers:identity.providerAvailability||{google:false,apple:false},calendarAuthorizationSeparate:true})));
 auth.post('/providers/:provider/complete',wrap(q=>identity.authenticate(q.params.provider,body(q,['challengeId','idToken','authorizationCode','name','entryMode','reauthPurpose']))));
 auth.post('/providers/:provider/cancel',wrap(q=>identity.cancel(q.params.provider,body(q,['challengeId']).challengeId)));
 auth.post('/deletion/status',wrap(q=>deletion.receiptStatus(body(q,['statusReceipt']).statusReceipt)));
 const invalid=(e,q,r,_next)=>r.status(e.type==='entity.too.large'?413:400).json(accountErrorBody('INVALID_REQUEST',q.get('Accept-Language')));account.use(invalid);auth.use(invalid);
 return {account,auth};
}
