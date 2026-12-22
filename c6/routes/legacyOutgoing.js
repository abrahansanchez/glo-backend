import express from 'express';
import twilio from 'twilio';
import jwt from 'jsonwebtoken';

export function mountLegacyVoice(app,config) {
  const {issuer,sessionSecret,accountSid,findOwner}=config;
  if(!sessionSecret||!issuer?.apiKeySecret||!/^SK[0-9a-f]{32}$/i.test(issuer.apiKeySid??'')||
    !/^AP[0-9a-f]{32}$/i.test(issuer.applicationSid??'')||!/^CR[0-9a-f]{32}$/i.test(issuer.pushCredentialSid??''))
    throw Error('LEGACY_VOICE_ISSUER_REQUIRED');
  app.get('/legacy/voice/token',async(req,res)=>{
    res.set('Cache-Control','no-store');
    let claims;
    const bearer=/^Bearer (\S+)$/.exec(req.get('authorization')??'');
    if(!bearer)return res.sendStatus(401);
    try {claims=jwt.verify(bearer[1],sessionSecret,{algorithms:['HS256']});}
    catch{return res.sendStatus(401);}
    if(!/^[a-f0-9]{24}$/i.test(claims.id??''))return res.sendStatus(401);
    try {
      const owner=await findOwner(claims.id);
      if(!owner||owner.accountDeletedAt||(claims.sv||0)!==(owner.sessionVersion||0))return res.sendStatus(401);
      const token=new twilio.jwt.AccessToken(accountSid,issuer.apiKeySid,issuer.apiKeySecret,{identity:claims.id,ttl:3600});
      token.addGrant(new twilio.jwt.AccessToken.VoiceGrant({incomingAllow:true,outgoingApplicationSid:issuer.applicationSid,pushCredentialSid:issuer.pushCredentialSid}));
      return res.json({identity:claims.id,token:token.toJwt()});
    }catch{return res.sendStatus(503);}
  });
  mountLegacyOutgoing(app,config);
}

// This callback uses the public legacy URL when validating Twilio's signature.
export function mountLegacyOutgoing(app,{origin,accountSid,authToken,findOwner,defaultCallerId}) {
  const path='/api/voice/outgoing';
  app.post(path,express.urlencoded({extended:false,limit:'16kb'}),async(req,res)=>{
    const body=req.body??{};
    if(body.AccountSid!==accountSid || !twilio.validateRequest(authToken,req.get('x-twilio-signature')??'',origin+path,body))
      return res.sendStatus(403);
    const identity=/^client:([a-f\d]{24})$/i.exec(body.Caller||body.From||'');
    if(!identity)return res.sendStatus(403);
    try {
      const owner=await findOwner(identity[1]);
      if(!owner||owner.accountDeletedAt)return res.sendStatus(403);
      const caller=owner.assignedTwilioNumber||owner.twilioPhoneNumber||owner.twilioNumber||defaultCallerId;
      const target=body.To||body.to||body.Called||body.called||body.DialTo||body.dialTo||body.Destination||body.destination;
      const result=new twilio.twiml.VoiceResponse();
      if(!target)result.say('Missing destination phone number.');
      else {
        if(!/^\+[1-9]\d{6,14}$/.test(target)||!/^\+[1-9]\d{6,14}$/.test(caller??''))return res.sendStatus(422);
        result.dial({callerId:caller}).number(target);
      }
      return res.type('text/xml').send(result.toString());
    }catch{return res.sendStatus(503);}
  });
}
