import jwt from 'jsonwebtoken';import {createHash} from 'node:crypto';import {identityError as fail} from './ProviderIdentity.js';
// Separate identity credentials; never reads or copies Calendar grants.
export class AppleIdentityCredentials{
 constructor({db,vault,verifyIdentity,clientId,teamId,keyId,privateKey,http=fetch,now=()=>new Date()}){Object.assign(this,{db,vault,verifyIdentity,clientId,teamId,keyId,privateKey,http,now});}
 clientSecret(){if(!this.clientId||!this.teamId||!this.keyId||!this.privateKey||!this.vault)throw fail('APPLE_REVOCATION_CONFIGURATION_REQUIRED',503);return jwt.sign({},this.privateKey,{algorithm:'ES256',keyid:this.keyId,issuer:this.teamId,audience:'https://appleid.apple.com',subject:this.clientId,expiresIn:300});}
 async post(path,body){const r=await this.http('https://appleid.apple.com/auth/'+path,{method:'POST',redirect:'error',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({...body,client_id:this.clientId,client_secret:this.clientSecret()}),signal:AbortSignal.timeout(8000)});if(!r.ok)throw fail('APPLE_PROVIDER_RECONCILIATION_REQUIRED',503);const text=await r.text();if(text.length>32768)throw fail('APPLE_PROVIDER_RECONCILIATION_REQUIRED',503);return text?JSON.parse(text):{};}
 async exchange({authorizationCode,identity,operationId,nonce,accountId=null}){
  if(typeof authorizationCode!=='string'||!authorizationCode||authorizationCode.length>4096)throw fail('APPLE_AUTHORIZATION_CODE_REQUIRED',400);
  this.clientSecret();const _id=createHash('sha256').update('apple-exchange:'+operationId).digest('hex'),store=this.db.collection('accountidentityprovideroperations'),old=await store.findOne({_id});
  if(old?.status==='COMPLETE')return old.credentials;if(old)throw fail('APPLE_PROVIDER_RECONCILIATION_REQUIRED',503);
  await store.insertOne({_id,status:'UNKNOWN',accountId,accountBindingStatus:'PENDING',challengeId:operationId,createdAt:this.now()});
  try{
   const r=await this.post('token',{grant_type:'authorization_code',code:authorizationCode});const check=await this.verifyIdentity('apple',r.id_token,nonce);if(check.subject!==identity.subject||typeof r.refresh_token!=='string')throw fail('INVALID_PROVIDER_IDENTITY',401);
   const credentials={context:_id,envelope:this.vault.seal({refreshToken:r.refresh_token},'identity:'+_id)};await store.updateOne({_id,status:'UNKNOWN'},{$set:{status:'COMPLETE',credentials}});return credentials;
  }catch{throw fail('APPLE_PROVIDER_RECONCILIATION_REQUIRED',503);}
 }
 async revoke(credentials){if(!credentials?.envelope)throw fail('APPLE_REVOCATION_CREDENTIAL_UNAVAILABLE',503);const {refreshToken}=this.vault.open(credentials.envelope,'identity:'+credentials.context);await this.post('revoke',{token:refreshToken,token_type_hint:'refresh_token'});return {status:'COMPLETE'};}
}
