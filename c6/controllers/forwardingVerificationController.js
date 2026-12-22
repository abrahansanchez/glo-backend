import twilio from 'twilio';
const VoiceResponse=twilio.twiml.VoiceResponse;
export function createForwardingVerificationHandlers({service,getBaseUrl=()=>'',logger=console}){
const {startForwardingTest,beginForwardingVerificationCall,isForwardingVerificationSessionActive,verifyForwardingDigits}=service;
const start = async (req, res, next) => {
  try {

    const barberId = req.user?.id || req.user?._id;
    if (!barberId) {
      return res.status(401).json({
        code: "UNAUTHORIZED",
        message: "User not authenticated",
      });
    }

    const forwardFromNumber =
      req.body?.forwardFromNumber ||
      req.query?.forwardFromNumber;

    if (!forwardFromNumber) {
      return res.status(400).json({
        code: "INVALID_FORWARDING_PHONE",
        message: "forwardFromNumber is required",
        field: "forwardFromNumber",
      });
    }

    const result = await startForwardingTest({
      barberId,
      forwardFromNumber,
      restartVerification: req.body?.restartVerification === true,
      expectedVerificationSessionId: req.body?.expectedVerificationSessionId || "",
    });

    return res.json({
      ok: true,
      ...result,
    });
  } catch (err) {
    logger.error('FORWARDING_TEST_FAILED',{code:err?.code||'FORWARDING_TEST_FAILED'});
    if (err?.code === "BARBER_NOT_FOUND") {
      return res.status(404).json({ code: err.code, message: err.message });
    }
    if (
      err?.code === "FORWARDING_NOT_READY" ||
      err?.code === "FORWARDING_ROUTING_NOT_ASSIGNED" ||
      err?.code === "FORWARDING_ROUTING_MIRROR_MISMATCH"
    ) {
      return res.status(err.status || 400).json({ code: err.code, message: err.message });
    }
    if (err?.code === "VERIFICATION_ALREADY_RUNNING") {
      return res.status(err.status || 409).json({
        code: err.code,
        message: err.message,
        verificationSessionId: err.verificationSessionId || undefined,
        verificationWindowExpiresAt: err.verificationWindowExpiresAt || undefined,
      });
    }
    if (
      err?.code === "TWILIO_TEST_NUMBER_MISSING" ||
      err?.code === "FORWARDING_VERIFICATION_SOURCE_MISSING" ||
      err?.code === "FORWARDING_VERIFICATION_SECRET_MISSING" ||
      err?.code === "FORWARDING_VERIFICATION_SECRET_WEAK"
    ) {
      return res.status(err.status || 500).json({ code: err.code, message: err.message });
    }
    if(err?.code==='OWNER_ACCOUNT_REQUIRED')return res.status(403).json({code:err.code});
    if(['FORWARDING_CONFIGURATION_REQUIRED','FORWARDING_CONFIGURATION_CHANGED'].includes(err?.code))return res.status(409).json({code:err.code});
    if (err?.code === "INVALID_FORWARDING_PHONE" && err?.field === "TWILIO_TEST_NUMBER") {
      return res.status(500).json({ code: err.code, message: err.message });
    }
    if (err?.code === "INVALID_FORWARDING_PHONE") {
      return res.status(400).json({
        code: err.code,
        message: err.message,
        field: err.field || undefined,
      });
    }
    if (err?.code === "TWILIO_CONFIG_MISSING") {
      return res.status(500).json({ code: err.code, message: err.message });
    }
    if (err?.code === "FORWARDING_TEST_CALL_FAILED") {
      return res.status(err.status || 502).json({
        code: err.code,
        message: err.message || "Failed to place forwarding verification call.",
        twilioCode: err.twilioCode || undefined,
      });
    }
    return res.status(500).json({
      code: "FORWARDING_TEST_FAILED",
      message: "Failed to start forwarding verification",
    });
  }
};

const incoming=async(req,res)=>{
    const verificationResult = await beginForwardingVerificationCall({
      to: req.body.To || req.body.Called || "",
      from: req.body.From || "",
      callSid: req.body.CallSid || "",
    });

    if (verificationResult?.active === true) {
      const twiml = new VoiceResponse();
      const gather = twiml.gather({
        input: "dtmf",
        numDigits: 6,
        timeout: 12,
        method: "POST",
        action: `${getBaseUrl(req)}/api/voice/forwarding-verification/digits?session=${encodeURIComponent(verificationResult.verificationSessionId)}`,
      });
      gather.say("Please enter your six digit Glo forwarding verification code.");
      twiml.say("We did not receive a valid code. Please try again from the app.");
      twiml.hangup();
      res.type("text/xml").send(twiml.toString());return true;
    }

    const verificationSessionActive = await isForwardingVerificationSessionActive({
      to: req.body.To || req.body.Called || "",
    });

    if (verificationSessionActive === true) {
      const twiml = new VoiceResponse();
      twiml.hangup();
      res.type("text/xml").send(twiml.toString());return true;
    }

return false;
};
const digits = async (req, res) => {
  try {
    const result = await verifyForwardingDigits({
      to: req.body.To || req.body.Called || "",
      callSid: req.body.CallSid || "",
      sessionId: req.query?.session || req.body?.session || "",
      digits: req.body.Digits || "",
    });

    const twiml = new VoiceResponse();
    if (result.verified === true) {
      twiml.say("Forwarding is verified. You can return to the Glo app.");
      twiml.hangup();
      return res.type("text/xml").send(twiml.toString());
    }

    twiml.say("That verification code was not accepted. Please return to the Glo app and try again.");
    twiml.hangup();
    return res.type("text/xml").send(twiml.toString());
  } catch (error) {
    logger.error("Error in handleForwardingVerificationDigits:", error);
    const twiml = new VoiceResponse();
    twiml.say("We could not verify forwarding right now. Please try again from the Glo app.");
    twiml.hangup();
    return res.type("text/xml").send(twiml.toString());
  }
};

return {start,incoming,digits};
}

export function createForwardingStatusHandler({Barber,getStrategyStatus,logger=console}){
const status = async (req, res) => {
  try {
    const barberId = req.user?._id;
    if (!barberId) {
      return res.status(401).json({ code: "UNAUTHORIZED", message: "Authentication required" });
    }

    const barber = await Barber.findById(barberId);
    if (!barber) {
      return res.status(404).json({ code: "BARBER_NOT_FOUND", message: "Barber not found" });
    }

    if (barber.staffOnlyAccount) return res.status(403).json({code:'STAFF_OWNER_SETUP_NOT_REQUIRED'});

    const status = await getStrategyStatus(barberId);
    return res.json({
      forwardFromNumber: status.forwardFromNumber,
      forwardToNumber: status.forwardToNumber,
      forwardingCarrier: status.forwardingCarrier,
      forwardingStatus: status.forwardingStatus,
      forwarding:status.forwarding??null,
      forwardingVerifiedAt: status.forwardingVerifiedAt,
      verificationSessionId: status.verificationSessionId,
      verificationWindowExpiresAt: status.verificationWindowExpiresAt,
      provisioningStatus: status.provisioningStatus,
      provisioningFailureClass: status.provisioningFailureClass,
      provisioningRetryAfter: status.provisioningRetryAfter,
      phoneSetupState: status.phoneSetupState,
      verified: status.forwarding?status.forwarding.independentlyVerified:status.forwardingStatus === "verified",
    });
  } catch (err) {
    logger.error("getForwardingStatus error:", err);
    if (err?.code === "BARBER_NOT_FOUND") {
      return res.status(404).json({ code: err.code, message: err.message });
    }
    if (err?.code === "TRIAL_REQUIRED") {
      return res.status(err.status || 400).json({ code: err.code, message: err.message });
    }
    return res.status(500).json({
      code: "FORWARDING_STATUS_FAILED",
      message: "Failed to load forwarding status",
    });
  }
};

return status;
}
