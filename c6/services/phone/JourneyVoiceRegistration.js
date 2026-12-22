import {randomUUID,createHash} from 'node:crypto';
import {Router} from 'express';

export const deviceIdValid=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{16,100}$/.test(id);
const digest=s=>createHash('sha256').update(s).digest('hex');

const registrationKey=(ownerId,deviceId,namespace)=>digest(ownerId+':'+deviceId+(namespace?':'+namespace:''));

export async function issueRegistrationChallenge(db,{ownerId,deviceId,credential,expiresAt,namespace}){
 const challenge=randomUUID();
 const now=new Date(),sameCredential={$eq:['$credential',credential]};
 const active={$and:[sameCredential,{$eq:['$state','SDK_REGISTERED']},{$gt:['$expiresAt',now]}]};
 const grant={hash:digest(challenge),expiresAt};
 await db.collection('journeyvoicedevices').updateOne({_id:registrationKey(ownerId,deviceId,namespace)},[{$set:{
  ownerId,deviceId,credential,state:{$cond:[active,'SDK_REGISTERED','TOKEN_ISSUED']},
  expiresAt:{$cond:[active,'$expiresAt',expiresAt]},
  challengeHash:{$cond:[active,'$challengeHash',null]},
  grants:{$slice:[{$concatArrays:[{$cond:[sameCredential,{$filter:{input:{$ifNull:['$grants',[]]},as:'g',cond:{$gt:['$$g.expiresAt',now]}}},[]]},[grant]]},-8]}
 }}],{upsert:true});
 return challenge;
}

export function registrationRoutes(db,credential,{namespace,tokenPath='/api/voice/token'}={}){
 const router=Router();
 router.get('/registration',async(q,r)=>{
  r.set('Cache-Control','no-store');
  const deviceId=q.query.deviceId;
  if(!deviceIdValid(deviceId))return r.status(400).json({code:'INVALID_REGISTRATION_DEVICE'});
  try{
   const ownerId=String(q.user._id);
   const row=await db().collection('journeyvoicedevices').findOne({_id:registrationKey(ownerId,deviceId,namespace),ownerId,deviceId,credential:await credential(ownerId)});
   const state=!row?'NOT_REGISTERED':row.expiresAt<=new Date()?'EXPIRED':row.state;
   const keep=state==='SDK_REGISTERED' && await db().collection('journeynumberchoices').findOne({_id:ownerId,'selected.strategy':'forward_existing'});
   const nextAction=keep?{type:'REVIEW_FORWARDING',method:'GET',path:'/api/phone/verification/activation/guidance'}:state==='SDK_REGISTERED'
    ? {type:'VERIFY_PUBLIC_LINE',method:'GET',path:'/api/phone/verification/activation'}
    : {type:'REGISTER_DEVICE',method:'GET',path:tokenPath+'?deviceId='+encodeURIComponent(deviceId)};
   return r.json({data:{state,expiresAt:row?.expiresAt||null,directRingingVerified:false,nextAction}});
  }catch{return r.status(503).json({code:'REGISTRATION_UNAVAILABLE'});}
 });
 router.post('/registration',async(q,r)=>{
  const {deviceId,challenge,outcome}=q.body||{},ownerId=String(q.user._id);
  if(!deviceIdValid(deviceId)||typeof challenge!=='string'||challenge.length!==36||!['REGISTERED','FAILED'].includes(outcome))
   return r.status(400).json({code:'INVALID_REGISTRATION_RESULT'});
  const state=outcome==='REGISTERED'?'SDK_REGISTERED':'SDK_FAILED';
  try{
   const devices=db().collection('journeyvoicedevices'),hash=digest(challenge),now=new Date();
   const key={_id:registrationKey(ownerId,deviceId,namespace),ownerId,deviceId,credential:await credential(ownerId)};
   const valid=await devices.findOne({...key,grants:{$elemMatch:{hash,expiresAt:{$gt:now},outcome:{$exists:false}}}});
   const grant=valid?.grants.find(g=>g.hash===hash);
   const preserve={$and:[{$eq:['$state','SDK_REGISTERED']},{$gt:['$expiresAt',now]}]};
   let result=grant && await devices.findOneAndUpdate({...key,grants:{$elemMatch:{hash,expiresAt:{$gt:new Date()},outcome:{$exists:false}}}},[{$set:{
    grants:{$map:{input:'$grants',as:'g',in:{$cond:[{$eq:['$$g.hash',hash]},{$mergeObjects:['$$g',{outcome}]},'$$g']}}},
    state:outcome==='REGISTERED'?state:{$cond:[preserve,'SDK_REGISTERED',state]},
    expiresAt:outcome==='REGISTERED'?{$cond:[preserve,{$max:['$expiresAt',grant.expiresAt]},grant.expiresAt]}:{$cond:[preserve,'$expiresAt',grant.expiresAt]},
    challengeHash:outcome==='REGISTERED'?hash:{$cond:[preserve,'$challengeHash',hash]}
   }}],{returnDocument:'after'});
   if(!result)result=await devices.findOne({...key,grants:{$elemMatch:{hash,outcome,expiresAt:{$gt:new Date()}}}});
   if(!result)result=await devices.findOneAndUpdate({...key,challengeHash:hash,expiresAt:{$gt:now},state:{$in:['TOKEN_ISSUED',state]}},
    {$set:{state}},{returnDocument:'after'});
   if(!result)return r.status(409).json({code:'REGISTER_AGAIN'});
   return r.set('Cache-Control','no-store').json({data:{state:result.state,expiresAt:result.expiresAt,directRingingVerified:false}});
  }catch{return r.status(503).json({code:'REGISTRATION_UNAVAILABLE'});}
 });
 return router;
}
