import Barber from '../models/Barber.js';
import {deviceIdValid,issueRegistrationChallenge} from '../services/phone/JourneyVoiceRegistration.js';
import twilio from "twilio";

export const createVoiceTokenHandler = ({incomingOnly=false,registrationDatabase=()=>Barber.db.db,credentialsFor,registrationNamespace}={}) => async (req, res) => {
  try {
    const env=credentialsFor?await credentialsFor(req.user):process.env;
    const { TWILIO_ACCOUNT_SID } = env;
    const TWILIO_API_KEY_SID =
      env.TWILIO_API_KEY_SID || env.TWILIO_API_KEY;
    const TWILIO_API_KEY_SECRET =
      env.TWILIO_API_KEY_SECRET || env.TWILIO_API_SECRET;

    const { TWILIO_TWIML_APP_SID, TWILIO_PUSH_CREDENTIAL_SID } = env;

    if (
      !TWILIO_ACCOUNT_SID ||
      !TWILIO_API_KEY_SID ||
      !TWILIO_API_KEY_SECRET ||
      (!incomingOnly && !TWILIO_TWIML_APP_SID) ||
      !TWILIO_PUSH_CREDENTIAL_SID
    ) {
      return res.status(500).json({
        error: "VOICE_TOKEN_CONFIG_MISSING",
        message:
          "Missing Twilio env vars: TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID/TWILIO_API_KEY, TWILIO_API_KEY_SECRET/TWILIO_API_SECRET, TWILIO_TWIML_APP_SID, TWILIO_PUSH_CREDENTIAL_SID",
      });
    }

    const barberId = req.user?.id || req.user?._id;
    if (!barberId) {
      return res.status(401).json({
        error: "UNAUTHORIZED",
        message: "Authenticated user identity missing.",
      });
    }

    const AccessToken = twilio.jwt.AccessToken;
    const VoiceGrant = AccessToken.VoiceGrant;

    const voiceGrant = new VoiceGrant({
      ...(!incomingOnly ? {outgoingApplicationSid: TWILIO_TWIML_APP_SID} : {}),
      pushCredentialSid: TWILIO_PUSH_CREDENTIAL_SID,
      incomingAllow: true,
      // sandbox: true, // enable only for APNs sandbox testing
    });

    const token = new AccessToken(
      TWILIO_ACCOUNT_SID,
      TWILIO_API_KEY_SID,
      TWILIO_API_KEY_SECRET,
      { identity: String(barberId),...(env.loanTokenTTL?{ttl:env.loanTokenTTL}:{}) }
    );

    token.addGrant(voiceGrant);

    let registrationChallenge;
    if(process.env.GLO_JOURNEY_V1_ENABLED==='true'&&req.query?.deviceId!==undefined){
      if(!deviceIdValid(req.query.deviceId)||req.user.staffOnlyAccount||req.user.productType!=='individual')
        return res.status(400).json({code:'INVALID_REGISTRATION_DEVICE'});
      registrationChallenge=await issueRegistrationChallenge(registrationDatabase(),{ownerId:String(barberId),deviceId:req.query.deviceId,
        credential:TWILIO_PUSH_CREDENTIAL_SID,namespace:registrationNamespace,expiresAt:new Date(Date.now()+token.ttl*1000)});
    }
    return res.set('Cache-Control','no-store').status(200).json({
      ...(registrationChallenge?{registrationChallenge}:{}),
      token: token.toJwt(),
      identity: String(barberId),
    });
  } catch (err) {
    if(err.voiceCode)return res.status(503).json({code:err.voiceCode});
    console.error("Voice token error:", err);
    return res.status(500).json({
      error: "VOICE_TOKEN_ERROR",
      message: err.message || "Failed to generate voice token.",
    });
  }
};
export const getVoiceToken = createVoiceTokenHandler();
