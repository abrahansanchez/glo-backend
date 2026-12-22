import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {identityError as fail} from './ProviderIdentity.js';
export class AppleSubjectCapture {
 constructor({identity,verifyIdentity,vault,accountId,now=()=>new Date()}){Object.assign(this,{identity,verifyIdentity,vault,accountId,now});this.store=identity.db.collection('appleidentitysubjectcaptures');}
 async owner(id,session){if(id!==this.accountId)throw fail('APPLE_CAPTURE_ACCOUNT_NOT_ALLOWED',403);const b=await this.identity.account(id,session);if(b.staffOnlyAccount||b.productType!=='shop')throw fail('APPLE_CAPTURE_ACCOUNT_NOT_ALLOWED',403);await this.identity.identityWritable(id,session);return b;}
 async challenge(id,{reauthToken}){
  const challengeId=randomUUID(),providerNonce=randomBytes(32).toString('base64url'),expiresAt=new Date(+this.now()+300000);
  await this.identity.transaction(async session=>{const b=await this.owner(id,session);await this.identity.consume(id,reauthToken,'LINK_IDENTITY',session);
   // One explicit capture per designated account. No automatic replacement on
   // expiry or failure; concurrent capture cannot consume a second grant.
   if(await this.store.findOne({_id:id},{session}))throw fail('APPLE_CAPTURE_ALREADY_EXISTS');
   await this.store.insertOne({_id:id,challengeId,purpose:'APPROVE_APPLE_SUBJECT',status:'PENDING',sessionVersion:b.sessionVersion||0,nonce:providerNonce,expiresAt,createdAt:this.now()},{session});
  });return {challengeId,providerNonce,nonceTransform:'DIRECT',expiresAt,purpose:'APPROVE_APPLE_SUBJECT',captureOnly:true};
 }
 async complete(id,{challengeId,idToken}){
  this.identity.challengeId(challengeId);const b=await this.owner(id),row=await this.store.findOne({_id:id,challengeId,purpose:'APPROVE_APPLE_SUBJECT',status:'PENDING',expiresAt:{$gt:this.now()}});
  if(!row)throw fail('APPLE_CAPTURE_CHALLENGE_EXPIRED',401);if(row.sessionVersion!==(b.sessionVersion||0))throw fail('SESSION_INVALID',401);
  // Deliberately cryptographic-only verifier, never normal principal verifier.
  // This endpoint grants no login/link authority and never receives a code.
  const attempt=await this.store.updateOne({_id:id,challengeId,status:'PENDING',expiresAt:{$gt:this.now()},$or:[{verificationAttempts:{$lt:3}},{verificationAttempts:{$exists:false}}]},{$inc:{verificationAttempts:1}});if(attempt.modifiedCount!==1)throw fail('APPLE_CAPTURE_ATTEMPT_LIMIT',429);
  const verified=await this.verifyIdentity('apple',idToken,row.nonce),fingerprint=createHash('sha256').update(verified.subject).digest('hex');
  const context='apple-subject-capture:'+id+':'+challengeId,envelope=this.vault.seal({subject:verified.subject},context),capturedAt=this.now(),approvalExpiresAt=new Date(+capturedAt+86400000);
  await this.identity.transaction(async session=>{const owner=await this.owner(id,session);if((owner.sessionVersion||0)!==row.sessionVersion)throw fail('SESSION_INVALID',401);
   const result=await this.store.updateOne({_id:id,challengeId,status:'PENDING',expiresAt:{$gt:this.now()}},{$set:{status:'AWAITING_OWNER_APPROVAL',fingerprint,envelope,context,capturedAt,approvalExpiresAt},$unset:{nonce:1}},{session});if(result.modifiedCount!==1)throw fail('APPLE_CAPTURE_CHALLENGE_EXPIRED',401);
  });return {status:'AWAITING_OWNER_APPROVAL',fingerprint,approvalExpiresAt,captureOnly:true,linked:false,sessionUnchanged:true};
 }
}
