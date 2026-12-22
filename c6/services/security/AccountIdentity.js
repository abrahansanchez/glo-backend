import {randomBytes,randomUUID,createHash} from 'node:crypto';import bcrypt from 'bcryptjs';import jwt from 'jsonwebtoken';import {Types} from 'mongoose';import {identityError as fail} from './ProviderIdentity.js';
import {parsePhoneNumberWithError} from 'libphonenumber-js/max';
import {initializeAccountIndexes} from './AccountIndexes.js';
const hash=v=>createHash('sha256').update(v).digest('hex');
function requireSignupEmail(provider,identity){
 let diagnosticCode;
 if(!identity.email)diagnosticCode='APPLE_EMAIL_MISSING';
 else if(!identity.emailVerified)diagnosticCode='APPLE_EMAIL_VERIFICATION_MISSING_OR_FALSE';
 else if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identity.email))diagnosticCode='APPLE_EMAIL_INVALID';
 if(diagnosticCode){
  const error=fail('VERIFIED_EMAIL_REQUIRED');
  if(provider==='apple')error.diagnosticCode=diagnosticCode;
  throw error;
 }
}
export class AccountIdentity{
 constructor({connection,Barber,verifyIdentity,providerCredentials,secret,allowNewAccounts=true,newOwnerProduct=null,nonceTransforms={google:'DIRECT',apple:'DIRECT'},now=()=>new Date()}){if(typeof secret!=='string'||secret.length<32)throw fail('ACCOUNT_SECRET_CONFIGURATION_REQUIRED',503);if(!nonceTransforms||typeof nonceTransforms!=='object'||Object.keys(nonceTransforms).some(p=>!['google','apple'].includes(p))||Object.values(nonceTransforms).some(v=>!['DIRECT','SHA256'].includes(v)))throw fail('IDENTITY_NONCE_CONFIGURATION_REQUIRED',503);Object.assign(this,{connection,Barber,verifyIdentity,providerCredentials,secret,allowNewAccounts,newOwnerProduct,now});this.nonceTransforms={google:'DIRECT',apple:'DIRECT',...nonceTransforms};this.db=connection.db;}
 async ready(){return initializeAccountIndexes(this.db);}
 async transaction(fn){const s=await this.connection.startSession();try{return await s.withTransaction(()=>fn(s));}finally{await s.endSession();}}
 async account(id,session){const q=this.Barber.findById(id);const b=await(session?q.session(session):q).lean();if(!b||b.accountDeletedAt)throw fail('UNAUTHORIZED',401);return b;}
 session(b){return jwt.sign({id:String(b._id),sv:b.sessionVersion||0},this.secret,{expiresIn:'7d'});}
 async grant(id,purpose,session){const token=randomBytes(32).toString('base64url'),expiresAt=new Date(+this.now()+300000);await this.db.collection('accountreauthgrants').insertOne({_id:hash(token),accountId:id,purpose,expiresAt,used:false},{session});return {reauthToken:token,expiresAt};}
 async passwordReauth(id,{password,purpose}){if(!['DELETE_ACCOUNT','LINK_IDENTITY','UNLINK_IDENTITY'].includes(purpose)||typeof password!=='string'||password.length>256)throw fail('INVALID_REAUTHENTICATION',400);const b=await this.account(id);if(b.passwordLoginEnabled===false||!await bcrypt.compare(password,b.password||''))throw fail('REAUTHENTICATION_FAILED',401);return this.grant(id,purpose);}
 async consume(id,token,purpose,session){if(typeof token!=='string'||token.length>128)throw fail('REAUTHENTICATION_REQUIRED',401);const r=await this.db.collection('accountreauthgrants').findOneAndUpdate({_id:hash(token),accountId:id,purpose,used:false,expiresAt:{$gt:this.now()}},{$set:{used:true}},{session,returnDocument:'after'});if(!r)throw fail('REAUTHENTICATION_REQUIRED',401);}
 available(provider){if(!['google','apple'].includes(provider))throw fail('INVALID_IDENTITY_CHALLENGE',400);if(this.providerAvailability?.[provider]===false)throw fail('IDENTITY_PROVIDER_NOT_CONFIGURED',503);}
 challengeId(value){if(typeof value!=='string'||! /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))throw fail('INVALID_IDENTITY_CHALLENGE',400);}
 async boundAccount(c,session){const b=await this.account(c.accountId,session);if((b.sessionVersion||0)!==c.sessionVersion)throw fail('SESSION_INVALID',401);return b;}
 async identityWritable(id,session){if(await this.db.collection('accountdeletions').findOne({accountId:id},{session}))throw fail('ACCOUNT_DELETION_PENDING');}
 async challenge(provider,{accountId=null,purpose='SIGN_IN',reauthToken,reauthPurpose}={}){
  if(!['google','apple'].includes(provider)||!['SIGN_IN','LINK_IDENTITY','REAUTHENTICATE'].includes(purpose)||purpose!=='SIGN_IN'&&!accountId)throw fail('INVALID_IDENTITY_CHALLENGE',400);
  this.available(provider);
  if(accountId&&purpose==='SIGN_IN'||purpose==='REAUTHENTICATE'&&!['DELETE_ACCOUNT','LINK_IDENTITY','UNLINK_IDENTITY'].includes(reauthPurpose))throw fail('INVALID_IDENTITY_CHALLENGE',400);
  const raw=randomBytes(32).toString('base64url'),providerNonce=hash(raw),nonceTransform=this.nonceTransforms[provider],nonce=nonceTransform==='SHA256'?hash(providerNonce):providerNonce,_id=randomUUID(),expiresAt=new Date(+this.now()+300000);
  await this.transaction(async session=>{let sessionVersion=null;if(accountId){const b=await this.account(accountId,session);sessionVersion=b.sessionVersion||0;if(purpose==='LINK_IDENTITY'){await this.identityWritable(accountId,session);await this.consume(accountId,reauthToken,'LINK_IDENTITY',session);}}await this.db.collection('accountauthchallenges').insertOne({_id,provider,accountId,purpose,reauthPurpose:reauthPurpose||null,sessionVersion,nonce,nonceTransform,expiresAt,status:'PENDING'},{session});});return {challengeId:_id,providerNonce,nonceTransform,expiresAt};
 }
 async cancel(provider,challengeId){this.challengeId(challengeId);if(!['google','apple'].includes(provider))throw fail('INVALID_IDENTITY_CHALLENGE',400);await this.db.collection('accountauthchallenges').updateOne({_id:challengeId,provider,status:'PENDING'},{$set:{status:'CANCELLED'}});return {status:'CANCELLED',sessionUnchanged:true};}
 async authenticate(provider,{challengeId,idToken,authorizationCode,name,entryMode='owner',reauthPurpose}){
  this.available(provider);this.challengeId(challengeId);
  const challenges=this.db.collection('accountauthchallenges'),c=await challenges.findOne({_id:challengeId,provider,status:'PENDING',expiresAt:{$gt:this.now()}});if(!c)throw fail('IDENTITY_CHALLENGE_EXPIRED',401);
  if(c.accountId)await this.boundAccount(c);
  if(c.purpose==='REAUTHENTICATE'&&c.reauthPurpose!==reauthPurpose)throw fail('INVALID_REAUTHENTICATION',400);
  if(c.accountId&&c.purpose==='LINK_IDENTITY')await this.identityWritable(c.accountId);
  const identity=await this.verifyIdentity(provider,idToken,c.nonce);
  const prior=await this.db.collection('accountidentities').findOne({provider,subject:identity.subject});
  if(provider==='apple'&&prior)await this.identityWritable(prior.accountId);
  if(c.purpose==='REAUTHENTICATE'&&(!prior||prior.accountId!==c.accountId||!['DELETE_ACCOUNT','LINK_IDENTITY','UNLINK_IDENTITY'].includes(reauthPurpose)))throw fail('REAUTHENTICATION_FAILED',401);
  if(c.purpose==='LINK_IDENTITY'&&prior&&prior.accountId!==c.accountId)throw fail('IDENTITY_ALREADY_LINKED');
  const subjectOnly=provider==='apple'&&this.newOwnerProduct==='individual'&&entryMode==='owner'&&!identity.email;
  const signupName=subjectOnly&&(name==null||name==='')?'Independent barber':name;
  const checkNewOwner=async session=>{
   if(!this.allowNewAccounts)throw fail('EXISTING_TEST_ACCOUNT_LINK_REQUIRED');
   if(!subjectOnly){
    requireSignupEmail(provider,identity);
    const escaped=identity.email.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    if(await this.Barber.findOne({email:{$regex:'^'+escaped+'$',$options:'i'}}).session(session).lean())throw fail('ACCOUNT_LINK_REQUIRED');
   }
   if(typeof signupName!=='string'||!signupName.trim()||signupName.length>120||!['owner','staff'].includes(entryMode))throw fail('ACCOUNT_DETAILS_REQUIRED',400);
  };
  if(c.purpose==='SIGN_IN'&&!prior)await checkNewOwner(null);
  // Apple requires a separately configured code-exchange/revocation adapter;
  // identity-only tokens cannot pretend to support subsequent token revocation.
  const credentials=provider==='apple'?await this.providerCredentials?.exchange({authorizationCode,identity,idToken,operationId:c._id,nonce:c.nonce,accountId:c.accountId||prior?.accountId||null}):null;
  if(provider==='apple'&&!credentials)throw fail('APPLE_REVOCATION_CONFIGURATION_REQUIRED',503);
  return this.transaction(async session=>{
   this.available(provider);if(c.accountId)await this.boundAccount(c,session);if(c.purpose==='LINK_IDENTITY'||provider==='apple'&&prior)await this.identityWritable(c.accountId||prior.accountId,session);
   const claimed=await challenges.updateOne({_id:c._id,status:'PENDING',expiresAt:{$gt:this.now()}},{$set:{status:'USED'}},{session});if(claimed.modifiedCount!==1)throw fail('IDENTITY_CHALLENGE_EXPIRED',401);
   const identities=this.db.collection('accountidentities'),existing=await identities.findOne({provider,subject:identity.subject},{session});let b;
   if(c.purpose==='REAUTHENTICATE'){if(!existing||existing.accountId!==c.accountId)throw fail('REAUTHENTICATION_FAILED',401);const owner=await this.account(c.accountId,session);if(!['DELETE_ACCOUNT','LINK_IDENTITY','UNLINK_IDENTITY'].includes(reauthPurpose))throw fail('INVALID_REAUTHENTICATION',400);if(credentials){await identities.updateOne({_id:existing._id},{$set:{credentials}},{session});await this.db.collection('accountidentityprovideroperations').updateOne({_id:credentials.context},{$set:{accountId:c.accountId,accountBindingStatus:'BOUND'}},{session});await this.Barber.collection.updateOne({_id:owner._id},{$inc:{authIdentityRevision:1}},{session});}return this.grant(c.accountId,reauthPurpose,session);}
   if(c.purpose==='LINK_IDENTITY'){
    b=await this.account(c.accountId,session);if(existing&&existing.accountId!==c.accountId)throw fail('IDENTITY_ALREADY_LINKED');
   }else if(existing)b=await this.account(existing.accountId,session);
   else{
    await checkNewOwner(session);
    b=new this.Barber({_id:new Types.ObjectId(),name:signupName.trim(),...(subjectOnly?{appleSubjectOnlySignup:true}:{email:identity.email}),phone:null,password:await bcrypt.hash(randomBytes(32).toString('base64url'),10),passwordLoginEnabled:false,...(entryMode==='owner'&&this.newOwnerProduct==='individual'?{productType:'individual'}:{}),staffOnlyAccount:entryMode==='staff'});await b.save({session});
   }
   const accountId=String(b._id);if(!existing)await identities.insertOne({provider,subject:identity.subject,accountId,createdAt:this.now(),...(credentials?{credentials}: {})},{session});else if(credentials)await identities.updateOne({_id:existing._id},{$set:{credentials}},{session});
   if(credentials)await this.db.collection('accountidentityprovideroperations').updateOne({_id:credentials.context},{$set:{accountId,accountBindingStatus:'BOUND'}},{session});
   await this.Barber.collection.updateOne({_id:b._id},{$inc:{authIdentityRevision:1}},{session});
   return {token:this.session(b),barber:{id:accountId,name:b.name,email:b.email??'',staffOnlyAccount:b.staffOnlyAccount===true},created:!existing&&c.purpose==='SIGN_IN',onboardingResumePath:'/api/onboarding/status?contract=mobile-v1',calendarAuthorizationUnchanged:true};
  });
 }
 async methods(id){const b=await this.account(id),rows=await this.db.collection('accountidentities').find({accountId:id},{projection:{provider:1,_id:0}}).toArray(),pending=await this.db.collection('accountidentityrevocations').find({accountId:id,status:{$ne:'COMPLETE'}},{projection:{_id:0,provider:1,status:1,reasonCode:1}}).toArray();return {password:b.passwordLoginEnabled!==false,providers:rows.map(r=>r.provider),pendingUnlinks:pending,calendarAuthorizationSeparate:true};}
 async unlink(id,provider,{reauthToken}){
  if(!['google','apple'].includes(provider))throw fail('INVALID_IDENTITY_CHALLENGE',400);await this.identityWritable(id);
  return this.transaction(async session=>{const b=await this.account(id,session);await this.consume(id,reauthToken,'UNLINK_IDENTITY',session);const identities=this.db.collection('accountidentities'),row=await identities.findOne({accountId:id,provider},{session});if(!row)return {unlinked:true,replayed:true};
   if(await this.db.collection('accountidentityrevocations').findOne({accountId:id,status:{$ne:'COMPLETE'}},{session}))throw fail('IDENTITY_UNLINK_PENDING');
   if(b.passwordLoginEnabled===false&&await identities.countDocuments({accountId:id},{session})<=1)throw fail('LAST_SIGN_IN_METHOD');
   if(provider==='apple'){
    if(!this.providerCredentials)throw fail('APPLE_REVOCATION_CONFIGURATION_REQUIRED',503);
    await this.Barber.collection.updateOne({_id:b._id},{$inc:{authIdentityRevision:1}},{session});
    await this.db.collection('accountidentityrevocations').updateOne({_id:String(row._id)},{$setOnInsert:{accountId:id,provider,status:'PENDING',credentials:row.credentials,createdAt:this.now()}},{upsert:true,session});return {status:'PENDING',unlinked:false,statusPath:'/api/account/identities'};
   }
   await this.Barber.collection.updateOne({_id:b._id},{$inc:{authIdentityRevision:1}},{session});await identities.deleteOne({_id:row._id},{session});return {unlinked:true,calendarAuthorizationUnchanged:true};});
 }
 async processUnlinks(){if(!this.providerCredentials)return {status:'CONFIGURATION_REQUIRED'};const store=this.db.collection('accountidentityrevocations');await store.updateMany({status:'PROCESSING',leaseUntil:{$lte:this.now()}},{$set:{status:'UNKNOWN',reasonCode:'IDENTITY_REVOCATION_RECONCILIATION_REQUIRED'}});const rows=await store.find({status:'PENDING'}).limit(5).toArray();for(const row of rows){const owned=await store.findOneAndUpdate({_id:row._id,status:'PENDING'},{$set:{status:'PROCESSING',leaseUntil:new Date(+this.now()+60000)}},{returnDocument:'after'});if(!owned)continue;try{
  const methods=await this.methods(row.accountId);if(!methods.password&&methods.providers.length<=1)throw fail('LAST_SIGN_IN_METHOD');
  await this.providerCredentials.revoke(row.credentials);
  await this.transaction(async session=>{const b=await this.account(row.accountId,session);await this.Barber.collection.updateOne({_id:b._id},{$inc:{authIdentityRevision:1}},{session});await this.db.collection('accountidentities').deleteOne({accountId:row.accountId,provider:row.provider},{session});await store.updateOne({_id:row._id,status:'PROCESSING'},{$set:{status:'COMPLETE'},$unset:{credentials:1}},{session});});
 }catch(e){await store.updateOne({_id:row._id,status:'PROCESSING'},{$set:{status:'UNKNOWN',reasonCode:/^[A-Z][A-Z0-9_]+$/.test(e.code||'')?e.code:'IDENTITY_REVOCATION_RECONCILIATION_REQUIRED'}});}}}
 async preferences(id,body){await this.account(id);if(body){if(Object.keys(body).some(k=>!['uiLanguage','ownerPush'].includes(k))||body.uiLanguage!==undefined&&!['en','es'].includes(body.uiLanguage)||body.ownerPush!==undefined&&(typeof body.ownerPush!=='object'||body.ownerPush===null||Array.isArray(body.ownerPush)||Object.entries(body.ownerPush).some(([k,v])=>!['appointments','calls','billing'].includes(k)||typeof v!=='boolean')))throw fail('INVALID_PREFERENCES',400);const values=Object.fromEntries(Object.entries(body).filter(([,v])=>v!==undefined));for(const [k,v]of Object.entries(values.ownerPush||{})){values['ownerPush.'+k]=v;}delete values.ownerPush;await this.db.collection('accountpreferences').updateOne({accountId:id},{$set:values,$setOnInsert:{accountId:id}},{upsert:true});}const p=await this.db.collection('accountpreferences').findOne({accountId:id});return {uiLanguage:p?.uiLanguage||'en',ownerPush:p?.ownerPush||{},receptionistLanguageUnchanged:true,customerSmsConsentUnchanged:true};}
 async profile(id,body){let b=await this.account(id);if(body){if(typeof body.name!=='string'||!body.name.trim()||body.name.length>120||/[\x00-\x1f]/.test(body.name)||!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0)throw fail('INVALID_ACCOUNT_PROFILE',400);const name=body.name.trim();if(b.name!==name||body.expectedRevision>(b.accountProfileRevision||0)){const result=await this.Barber.findOneAndUpdate({_id:b._id,...(body.expectedRevision===0?{$or:[{accountProfileRevision:0},{accountProfileRevision:{$exists:false}}]}:{accountProfileRevision:body.expectedRevision})},{$set:{name},$inc:{accountProfileRevision:1}},{new:true}).lean();if(!result)throw fail('ACCOUNT_PROFILE_CHANGED');b=result;}}return {id:String(b._id),name:b.name,email:b.email??'',contactPhone:b.phone||null,productType:b.productType||null,accountKind:b.staffOnlyAccount?'STAFF':'OWNER',revision:b.accountProfileRevision||0,preferencesPath:'/api/account/preferences',phoneSetupPath:b.staffOnlyAccount?null:'/api/phone/setup',workspaceDiscoveryPath:'/api/booking/v1/workspaces'};}
 async contact(id,{phone,expectedRevision}){const b=await this.account(id);let parsed;try{parsed=parsePhoneNumberWithError(phone,{extract:false});}catch{}if(!parsed?.isValid()||parsed.number!==phone||!Number.isSafeInteger(expectedRevision)||expectedRevision<0)throw fail('INVALID_CONTACT_NUMBER',400);if(b.phone===phone&&expectedRevision<=(b.accountProfileRevision||0))return {contactPhone:phone,revision:b.accountProfileRevision||0,verified:false,ownershipVerified:false};const result=await this.Barber.findOneAndUpdate({_id:b._id,...(expectedRevision===0?{$or:[{accountProfileRevision:0},{accountProfileRevision:{$exists:false}}]}:{accountProfileRevision:expectedRevision})},{$set:{phone},$inc:{accountProfileRevision:1}},{new:true}).lean();if(!result)throw fail('ACCOUNT_PROFILE_CHANGED');return {contactPhone:phone,revision:result.accountProfileRevision,verified:false,ownershipVerified:false};}
 async notificationStatus(id,runtime){const b=await this.account(id),preferences=await this.preferences(id),deliveryStates=b.staffOnlyAccount?[]:await this.db.collection('messagedeliveries').aggregate([{$match:{barberId:b._id,notificationOutbox:true}},{$group:{_id:{status:'$status',providerStatus:'$providerStatus'},count:{$sum:1}}},{$limit:20}]).toArray();return {ownerPush:{tokenRegistered:!!b.expoPushToken,preferences:preferences.ownerPush,deliveryVerified:false},customerSms:{applicable:!b.staffOnlyAccount,policyEnabled:!b.staffOnlyAccount&&b.appointmentNotificationPolicyEnabled===true,dispatchEnabled:runtime?.dispatchEnabled===true,workerEnabled:runtime?.workerEnabled===true,remindersEnabled:runtime?.remindersEnabled===true,deliveryStates:deliveryStates.map(r=>({status:r._id.status,providerStatus:r._id.providerStatus||null,count:r.count})),carrierApprovalVerified:false},preferencesAreNotCustomerConsent:true};}
 async signOut(id){const b=await this.account(id);await this.Barber.collection.updateOne({_id:b._id},{$inc:{sessionVersion:1},$unset:{expoPushToken:1,expoPushUpdatedAt:1}});return {signedOut:true,scope:'ALL_SESSIONS',subscriptionUnchanged:true,carrierForwardingUnchanged:true};}
}
