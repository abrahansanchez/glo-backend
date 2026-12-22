const providers=new Map([['t mobile usa inc','T_MOBILE_US'],['t mobile usa','T_MOBILE_US'],['t mobile','T_MOBILE_US'],
 ['verizon wireless','VERIZON_US'],['cellco partnership dba verizon wireless','VERIZON_US'],
 ['mint mobile','MINT_US'],['at t wireless','ATT_US'],['at t mobility','ATT_US'],['at t mobility llc','ATT_US']]);

export function carrierSuggestion(result,number){
 const info=result?.lineTypeIntelligence;
 const valid=result?.valid===true&&result.phoneNumber===number&&info&&!info.error_code;
 const country=valid?result.countryCode:null;
 const lineType=valid&&info.type==='mobile'?'WIRELESS':null;
 const carrierName=valid&&typeof info.carrier_name==='string'?info.carrier_name:null;
 const name=carrierName?.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
 return {publicNumber:number,country,lineType,lookupLineType:valid?info.type??null:null,carrierName,suggestedCarrier:providers.get(name)??null,
  requiresProviderConfirmation:true,nextAction:country==='US'&&lineType?'CONFIRM_PROVIDER':'GET_SETUP_HELP'};
}
