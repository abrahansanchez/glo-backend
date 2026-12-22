import {createHash,createPublicKey} from 'node:crypto';
import jwt from 'jsonwebtoken';

// A carrier integration may deliver a signed observation into this backend's
// isolated receipt collection. This reader has no call or routing capability.
export function carrierReceiptReader({db,publicKey,issuer,audience,evidenceMode='CARRIER_OBSERVED',now=()=>new Date()}){
 if(!issuer||!audience||!['SIMULATED','CARRIER_OBSERVED'].includes(evidenceMode))throw Error('CARRIER_RECEIPT_CONFIG_INVALID');
 const key=createPublicKey(publicKey);
 if(key.asymmetricKeyType!=='rsa'||key.asymmetricKeyDetails?.modulusLength<2048)throw Error('CARRIER_RECEIPT_KEY_INVALID');
 return {evidenceMode,async observe(probe){
  if(!probe.simRef||!probe.bridgeNumber||probe.publicNumber===probe.bridgeNumber)return null;
  const row=await db.collection('journeycarrierreceipts').findOne({_id:probe._id,ownerId:probe.ownerId},{projection:{receipt:1}});
  if(typeof row?.receipt!=='string'||row.receipt.length>8192)return null;
  const time=+now();
  let proof;
  try{
   proof=jwt.verify(row.receipt,key,{algorithms:['RS256'],issuer,audience,subject:probe.ownerId,clockTimestamp:Math.floor(time/1000)});
  }catch{return null;}
  if(proof.aud!==audience||proof.evidenceMode!==evidenceMode||proof.ownerId!==probe.ownerId||
     proof.operationId!==probe._id||proof.direction!==probe.direction||proof.revision!==probe.revision||
     proof.dialedNumber!==probe.publicNumber||proof.bridgeNumber!==probe.bridgeNumber||proof.providerSid!==probe.providerSid||
     proof.simRef!==probe.simRef||proof.carrier!==probe.carrier||proof.mode!==probe.mode||
     !Number.isSafeInteger(proof.exp)||!Number.isSafeInteger(proof.iat)||proof.iat>Math.floor(time/1000)||
     !Number.isSafeInteger(proof.observedAt)||proof.observedAt<+probe.createdAt||proof.observedAt>time||
     proof.observedAt>=(proof.iat+1)*1000||typeof proof.callId!=='string'||!proof.callId.length||proof.callId.length>160)return null;
  return {...proof,receiptDigest:createHash('sha256').update(row.receipt).digest('hex')};
 }};
}
