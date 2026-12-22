// Portable narrow Mac handoff: wire existing accepted buttons/Linking adapter,
// not a new screen. No automatic dialing, POST or readiness mutation.
export function tMobileForwardingActions({destination,sourceSaved=false,synthetic=false}={}){
 const supported=/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(destination||'');
 return {carrier:'T_MOBILE_US',mode:'UNCONDITIONAL',enable:{label:'Enable forwarding',enabled:!synthetic&&sourceSaved&&supported,command:supported?'**21*'+destination.slice(1)+'#':null},disable:{label:'Disable forwarding',enabled:!synthetic,command:'##21#'},requiresOwnerCall:true,openingDialerVerifiesForwarding:false};
}
export async function openTMobileForwarding({action,destination,sourceSaved,synthetic,openPreparedDialer}){
 const actions=tMobileForwardingActions({destination,sourceSaved,synthetic}),selected=actions[action];
 if(!['enable','disable'].includes(action)||!selected?.enabled)return {status:'BLOCKED',reasonCode:synthetic?'SYNTHETIC_DIALER_DISABLED':'FORWARDING_CONFIGURATION_REQUIRED'};
 if(typeof openPreparedDialer!=='function')return {status:'MANUAL_FALLBACK',reasonCode:'DIALER_UNAVAILABLE',command:selected.command};
 try{if(await openPreparedDialer(selected.command)===false)throw Error('DIALER_UNAVAILABLE');return {status:'DIALER_REQUESTED',requiresOwnerCall:true,forwardingVerified:false};}catch{return {status:'MANUAL_FALLBACK',reasonCode:'DIALER_UNAVAILABLE',command:selected.command};}
}
