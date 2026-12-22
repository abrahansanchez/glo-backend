import {journeyCalendarProgress} from '../journeyCalendarProgress.js';
import twilio from 'twilio';

const validNumber = value => typeof value === 'string' && /^\+[1-9]\d{7,14}$/.test(value);
const collection = db => db.collection('ownerpersonalcallrules');
const view = row => ({revision:row?.revision ?? 0, decision:row?.decision ?? 'UNSET', numbers:row?.numbers ?? []});

export function personalCallRules(db) {
 return async (req,res) => {
  res.set('Cache-Control','no-store');
  const owner=req.user;
  if (!owner?._id || owner.staffOnlyAccount || owner.accountDeletedAt || owner.productType!=='individual')
   return res.status(403).json({code:'OWNER_ACCOUNT_REQUIRED'});
  const key=String(owner._id), rows=collection(db);
  try {
   const next=async decision=>(await journeyCalendarProgress(db,key,{rules:{decision},deviceId:req.query?.deviceId})).nextAction;
   if(req.method==='GET'){
    const data=view(await rows.findOne({_id:key}));
    if(data.decision!=='UNSET')data.nextAction=await next(data.decision);
    return res.json({data});
   }
   const {revision,decision,numbers}=req.body||{};
   if(Object.keys(req.body||{}).sort().join(',')!=='decision,numbers,revision' || !Number.isSafeInteger(revision) || revision<0 ||
      !['SAVED','SKIPPED'].includes(decision) || !Array.isArray(numbers) || numbers.length>200 ||
      !numbers.every(validNumber) || decision==='SKIPPED'&&numbers.length)
    return res.status(400).json({code:'INVALID_PERSONAL_CALL_RULES'});
   // Resolve prerequisites before committing so a subsequent lookup cannot turn a saved write into a failure response.
   const nextAction=await next(decision);
   const normalized=[...new Set(numbers)].sort();
   const row=await rows.findOneAndUpdate({_id:key,revision},{$set:{decision,numbers:normalized},$inc:{revision:1}},
    {upsert:revision===0,returnDocument:'after'});
   if(!row)return res.status(409).json({code:'RULES_CHANGED'});
   return res.json({data:{...view(row),nextAction}});
  }catch(error){return res.status(error.code===11000?409:503).json({code:error.code===11000?'RULES_CHANGED':'RULES_UNAVAILABLE'});}
 };
}

export async function isPersonalCaller(db,businessId,from) {
 return validNumber(from) && Boolean(await collection(db).findOne({_id:String(businessId),numbers:from},{projection:{_id:1}}));
}

export async function personalCallResponse(db,businessId,from) {
 if(!await isPersonalCaller(db,businessId,from))return null;
 const response=new twilio.twiml.VoiceResponse();
 response.dial({timeout:12}).client(String(businessId));
 response.hangup();
 return response.toString();
}
