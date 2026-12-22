export function allCallMethod({carrier,country,lineType,deviceModel,mode,number},direction){
 const legacy=carrier==='T_MOBILE_US'&&country===undefined&&lineType===undefined;
 if(mode!=='UNCONDITIONAL'||(!legacy&&(country!=='US'||lineType!=='WIRELESS'))||!/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(number))return null;
 const enable=direction==='activation';
 if(carrier==='ATT_US'&&['IPHONE_13','IPHONE_16'].includes(deviceModel)){
  return {method:'PHONE_SETTINGS',commands:[],steps:['Settings','Apps','Phone','Call Forwarding',...(enable?['On','Forward To',number]:['Off'])]};
 }
 let command;
 if(['T_MOBILE_US','MINT_US'].includes(carrier))command=enable?'**21*'+number.slice(1)+'#':'##21#';
 else if(carrier==='VERIZON_US')command=enable?'*72'+number.slice(2):'*73';
 else return null;
 return {method:'DIAL',commands:[command]};
}
