import {deviceIdValid} from './phone/JourneyVoiceRegistration.js';

export async function journeyCalendarProgress(db, ownerId, {rules,deviceId}={}) {
  const connections = await db.collection('calendarconnections').find({
    accountId: ownerId, businessId: ownerId, status: 'CONNECTED', mode: 'export', staffCalendarId:null
  }).sort({updatedAt:-1,_id:1}).project({_id:1,revision:1}).toArray();
  const source = connections.length && await db.collection('calendarsources').findOne({
    businessId: ownerId, accountId: ownerId, $or: connections.map(c=>({connectionId:c._id,connectionRevision:c.revision??null})), staffCalendarId: null,
    required: true, exportEnabled: true, accessRole: {$in: ['owner', 'writer']}, status: {$in: ['PENDING', 'READY']}
  });
  const skipped=!source&&!!await db.collection('journeycalendardecisions').findOne({_id:ownerId,decision:'SKIPPED'});
  if (!skipped && !source && connections.length) {
    const connectionId=connections[0]._id;
    return {nextAction:{type:'SELECT_CALENDAR',connectionId,method:'GET',
      path:'/api/calendar/businesses/'+ownerId+'/connections/'+encodeURIComponent(connectionId)+'/calendars'}};
  }
  if (!skipped && !source) return {skipAction:{method:'POST',path:'/api/calendar/skip'},nextAction: {type: 'CONNECT_CALENDAR', method: 'POST', path: '/api/calendar/businesses/'+ownerId+'/oauth', mode: 'export'}};
  if(rules===undefined)rules=await db.collection('ownerpersonalcallrules').findOne({_id:ownerId});
  const privacySaved = ['SAVED', 'SKIPPED'].includes(rules?.decision);
  return {calendarId: source?.calendarId??null,...(skipped?{calendarSkipped:true}:{}), nextAction: privacySaved
    ? {type:'CHECK_DEVICE_REGISTRATION', method:'GET', ...(deviceIdValid(deviceId)
       ? {path:'/api/voice/registration?deviceId='+encodeURIComponent(deviceId)}
       : {path:'/api/voice/registration',requiredQuery:['deviceId']})}
    : {type: 'PERSONAL_CALLS', method: 'GET', path: '/api/phone/personal-calls'}};
}

export function mountCalendarSkip(app,{protect,Barber,commercial}){
 app.post('/api/calendar/skip',protect,async(q,r)=>{
  try{
   const id=String(q.user._id);
   if(q.user.productType!=='individual'||q.user.staffOnlyAccount)return r.sendStatus(403);
   if(Object.keys(q.body||{}).length)return r.status(400).json({code:'INVALID_REQUEST'});
   if(!(await commercial.service.status(id)).commercialReady)return r.status(409).json({code:'BUSINESS_SUBSCRIPTION_REQUIRED'});
   await Barber.db.db.collection('journeycalendardecisions').updateOne({_id:id},{$set:{decision:'SKIPPED'}},{upsert:true});
   return r.json({data:await journeyCalendarProgress(Barber.db.db,id)});
  }catch{return r.status(503).json({code:'CALENDAR_UNAVAILABLE'});}
 });
}
