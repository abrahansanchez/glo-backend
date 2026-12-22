import jwt from 'jsonwebtoken';import {createPublicKey} from 'node:crypto';
export const identityError=(code,status=409)=>Object.assign(Error(code),{code,status});
export function providerIdentityVerifier({audiences={},authorizedParties={},http=fetch,now=()=>new Date(),jwks,onValidated}={}){
 const definitions={google:{issuer:['https://accounts.google.com','accounts.google.com'],url:'https://www.googleapis.com/oauth2/v3/certs'},apple:{issuer:['https://appleid.apple.com'],url:'https://appleid.apple.com/auth/keys'}},cache=new Map();
 return async(provider,idToken,nonce)=>{
  const def=definitions[provider],aud=audiences[provider];if(!def||!Array.isArray(aud)||!aud.length)throw identityError('IDENTITY_PROVIDER_NOT_CONFIGURED',503);
  if(typeof idToken!=='string'||idToken.length>16384||typeof nonce!=='string')throw identityError('INVALID_PROVIDER_IDENTITY',401);
  const decoded=jwt.decode(idToken,{complete:true});if(decoded?.header?.alg!=='RS256'||typeof decoded.header.kid!=='string'||decoded.header.kid.length>128)throw identityError('INVALID_PROVIDER_IDENTITY',401);
  let entry=cache.get(provider);
  if(!entry||entry.expires<=+now()){
   let keys;if(jwks)keys=await jwks(provider);else{const r=await http(def.url,{redirect:'error',signal:AbortSignal.timeout(5000)});if(!r.ok)throw identityError('IDENTITY_PROVIDER_UNAVAILABLE',503);const raw=await r.text();if(raw.length>65536)throw identityError('IDENTITY_PROVIDER_UNAVAILABLE',503);keys=JSON.parse(raw).keys;}
   if(!Array.isArray(keys)||keys.length>20)throw identityError('IDENTITY_PROVIDER_UNAVAILABLE',503);entry={keys,expires:+now()+60000};cache.set(provider,entry);
  }
  const key=entry.keys.find(k=>k.kid===decoded.header.kid&&k.kty==='RSA'&&(!k.use||k.use==='sig')&&(!k.alg||k.alg==='RS256'));if(!key)throw identityError('INVALID_PROVIDER_IDENTITY',401);
  let claims;try{claims=jwt.verify(idToken,createPublicKey({key,format:'jwk'}),{algorithms:['RS256'],issuer:def.issuer,audience:aud,clockTimestamp:Math.floor(+now()/1000),clockTolerance:5});}catch{throw identityError('INVALID_PROVIDER_IDENTITY',401);}
  const parties=authorizedParties[provider]||aud;if(!Array.isArray(parties)||typeof claims.sub!=='string'||!claims.sub||claims.sub.length>255||claims.nonce!==nonce||!Number.isFinite(claims.exp)||!Number.isFinite(claims.iat)||claims.iat>+now()/1000+5||Array.isArray(claims.aud)&&claims.aud.length!==1||claims.azp&&!parties.includes(claims.azp))throw identityError('INVALID_PROVIDER_IDENTITY',401);
  if(onValidated)await onValidated({provider,audienceMatched:true,nonceMatched:true});
  return {provider,subject:claims.sub,email:typeof claims.email==='string'?claims.email.trim().toLowerCase():null,emailVerified:claims.email_verified===true||claims.email_verified==='true',privateEmail:provider==='apple'&&(claims.is_private_email===true||claims.is_private_email==='true')};
 };
}
