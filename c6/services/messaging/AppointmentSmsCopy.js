export function appointmentSmsCopy({brand,time,zone,language,purpose}){
 const es=language==='es';
 const action=(es?{confirmation:'Cita confirmada',cancellation:'Cita cancelada',reschedule:'Cita reprogramada',reminder:'Recordatorio de cita'}:{confirmation:'Appointment confirmed',cancellation:'Appointment canceled',reschedule:'Appointment rescheduled',reminder:'Appointment reminder'})[purpose];
 if(!action)throw Error('INVALID_APPOINTMENT_SMS_PURPOSE');
 return `${brand}: ${action}: ${time} (${zone}). ${es?'Responde STOP para darte de baja o HELP para ayuda.':'Reply STOP to opt out or HELP for help.'}`;
}

export function appointmentCampaignContent({displayName,privacyUrl,termsUrl,optInProofUrl},consentEvidenceVerified){
 if(consentEvidenceVerified!==true||typeof displayName!=='string'||![privacyUrl,termsUrl,optInProofUrl].every(x=>typeof x==='string'&&x.startsWith('https://')))throw Error('CAMPAIGN_CONSENT_PROOF_REQUIRED');
 const examples=[['confirmation','en','Dec 8, 2026 2:30 PM'],['reschedule','en','Dec 9, 2026 3:00 PM'],['cancellation','en','Dec 9, 2026 3:00 PM'],['confirmation','es','08/12/2026 2:30 PM']];
 return {
  Description:`${displayName} sends appointment confirmation, reschedule and cancellation texts to customers who separately opt in. No marketing or reminders. Message frequency varies with appointment activity.`,
  MessageFlow:`Customers can optionally select a separate, unchecked appointment SMS consent checkbox alongside the program disclosures before confirming a booking. Proof: ${optInProofUrl}. Privacy: ${privacyUrl}. Terms: ${termsUrl}. STOP opts out. HELP requests help. START does not establish appointment consent.`,
  MessageSamples:examples.map(([purpose,language,time])=>appointmentSmsCopy({brand:displayName,purpose,language,time,zone:'America/New_York'})),
  PrivacyPolicyUrl:privacyUrl,TermsAndConditionsUrl:termsUrl,SubscriberOptIn:true,HasEmbeddedLinks:false,HasEmbeddedPhone:false,AgeGated:false,DirectLending:false
 };
}
