import express from 'express';

export async function mountOwnerDeviceRegistration(app,{Barber,protect}){
 const owners=Barber.collection;
 await owners.createIndex({expoPushToken:1},{unique:true,partialFilterExpression:{expoPushToken:{$type:'string'}}});
 app.post('/api/push/register',protect,express.json({limit:'2kb'}),async(q,r)=>{
  const token=q.body?.expoPushToken;
  if(typeof token!=='string'||!/^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]{1,256}\]$/.test(token)||
     Object.keys(q.body).some(key=>key!=='expoPushToken'))return r.status(400).json({code:'INVALID_EXPO_PUSH_TOKEN'});
  try{
   await Barber.db.transaction(async session=>{
    await owners.updateMany({_id:{$ne:q.user._id},expoPushToken:token},
     {$unset:{expoPushToken:1,expoPushUpdatedAt:1}},{session});
    const version=q.user.sessionVersion||0;
    const result=await owners.updateOne({_id:q.user._id,accountDeletedAt:null,sessionVersion:version||{$in:[0,null]}},
     {$set:{expoPushToken:token,expoPushUpdatedAt:new Date()}},{session});
    if(!result.matchedCount)throw Object.assign(Error('SESSION_INVALID'),{status:401});
   });
   return r.json({ok:true});
  }catch(error){
   return error.status===401?r.status(401).json({code:'SESSION_INVALID'}):r.status(503).json({code:'PUSH_REGISTRATION_RETRY'});
  }
 });
}
