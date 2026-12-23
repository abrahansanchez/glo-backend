import {isProviderDatabase} from './services/hostedSignupScope.js';
import express from 'express';
import {mountLegacyVoice} from './routes/legacyOutgoing.js';
import mongoose from 'mongoose';
import twilio from 'twilio';
import { mountForwardingInventory } from './scripts/lib/c6ForwardingInventory.mjs';
import { verifiedProductionVoiceSid } from './scripts/lib/c6ProductionVoice.mjs';
import { mountHostedJourney } from './scripts/lib/hostedJourney.mjs';
import { c6DeletionOptions } from './scripts/lib/c6Deletion.mjs';
import { mountSignupProfile } from './services/security/JourneySignupProfile.js';
import { journeyNumberRoutes } from './services/JourneyNumberRoutes.js';
import { guidedForwardingView } from './services/phone/JourneyLineVerification.js';
import { createGoogleTransport } from './services/calendar/GoogleTransport.js';
import { TokenVault } from './services/calendar/TokenVault.js';
import { startForwardingCloseout } from './scripts/lib/c6ForwardingRelease.mjs';

// Provider-enabled composition requires a separately supplied private deployment profile.
export async function prepareProviders(app, config, {connection, Barber, Assignment, Subscription,
  stripe, revision, jwtSecret, protect}) {
  const {origin, identity, voice, calendar} = config;
  const url = new URL(origin);
  if (origin !== url.origin + '/c6' || url.protocol !== 'https:' ||
      !isProviderDatabase(connection.name) || !Array.isArray(calendar.allowedCalendarIds) ||
      !calendar.allowedCalendarIds.length) throw Error('HOSTED_PROFILE_INVALID');
  const identityRuntime = await mountSignupProfile({connection, hostedConnection:connection,
    revision, Barber, Assignment, Subscription, deviceJourney:true, credentials:{...identity,jwtSecret},
    closeout:{resourceApp:app,...c6DeletionOptions({db:connection.db,Barber,stripeProvider:()=>stripe,
      calendarService:()=>app.locals.googleCalendar?.service})}});
  app.use((req,res,next)=>/^\/api\/(auth\/(?:deletion\/status$|providers(?:\/|$))|account(?:\/|$))/.test(req.path)
    ? identityRuntime.app(req,res,next) : next());
  const forwarding=await mountForwardingInventory(app,{express,Barber,Assignment,config:voice.inventory,
    keys:voice.keys,retell:voice.retell,origin,pin:voice.agent});
  Object.assign(app.locals,{guidedForwardingView,forwardingInventory:forwarding.inventory,
    guidedLineTransport:forwarding.transport,forwardingCredentials:forwarding.credentialsFor});
  const client=twilio(voice.keys.accountSid,voice.keys.token);
  app.locals.productionVoiceSid=await verifiedProductionVoiceSid(voice.production,voice.keys,client);
  if (!app.locals.productionVoiceSid) throw Error('PRODUCTION_VOICE_CREDENTIAL_UNVERIFIED');
  let legacy;
  if (process.env.C6_LEGACY_ROUTE_OWNER !== 'parent') {
    if(!process.env.C6_LEGACY_DIRECTORY_READ_URI)throw Error('LEGACY_DIRECTORY_REQUIRED');
    legacy=await mongoose.createConnection(process.env.C6_LEGACY_DIRECTORY_READ_URI,
        {autoCreate:false,autoIndex:false,maxPoolSize:1,serverSelectionTimeoutMS:5000}).asPromise();
      mountLegacyVoice(app,{origin:url.origin,accountSid:voice.keys.accountSid,authToken:voice.keys.token,
        issuer:config.legacyVoiceIssuer,sessionSecret:process.env.C6_LEGACY_SESSION_SECRET,
        defaultCallerId:config.legacyOutgoingCallerId,
        findOwner:id=>legacy.db.collection('barbers').findOne({_id:new mongoose.Types.ObjectId(id)},
          {projection:{assignedTwilioNumber:1,twilioPhoneNumber:1,twilioNumber:1,accountDeletedAt:1,sessionVersion:1}})});
  }
  const returnUrl=origin+'/calendar/return';
  let stopRelease, guidedWorker;
  return {
    mountVoice:commercial=>forwarding.mountBooking(commercial),
    async mount(commercial,handlers) {
      app.use('/api/number',protect,journeyNumberRoutes({Barber,Assignment,Subscription,
        optionsForOwner:id=>forwarding.inventory.options(id)}));
      guidedWorker=await mountHostedJourney(app,{Barber,Assignment,protect,handlers,commercial,express,calendarOptions:{
        provider:createGoogleTransport({enabled:true,http:fetch,clientId:calendar.clientId,clientSecret:calendar.clientSecret,
          allowedCalendarIds:calendar.allowedCalendarIds,redirectUri:origin+'/api/calendar/google/callback'}),
        vault:new TokenVault({keys:{c6:Buffer.from(identity.vaultKey,'base64')},activeKeyId:'c6'}),
        calendarApproval:()=>calendar.allowedCalendarIds,principalEmailFor:()=>calendar.principalEmail,
        returnUrls:[returnUrl]}});
      app.get('/calendar/return',(_req,res)=>res.set('Cache-Control','no-store').type('text')
        .send('Return to Glō to finish choosing your booking calendar.'));
      if(process.env.C6_RELEASE_WORKER==='enabled'){
        const protectedNumbers=voice.protectedNumbers;
        if(!Array.isArray(protectedNumbers) || ![voice.inventory.destination,voice.inventory.caller].every(n=>n && protectedNumbers.includes(n))) {
          throw Error('PROTECTED_DESTINATIONS_REQUIRED');
        }
        stopRelease=startForwardingCloseout({db:connection.db,mongo:connection.getClient(),client,
          accountSid:voice.keys.accountSid,incoming:voice.inventory.incoming,protectedNumbers});
      }
    },
    close:()=>Promise.all([guidedWorker?.close(),stopRelease?.(),identityRuntime.stop()]),
    closeDirectory:()=>legacy?.close()
  };
}
