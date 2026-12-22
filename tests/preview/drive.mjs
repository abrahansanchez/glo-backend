import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {pathToFileURL} from 'node:url';

export async function drive({origin,key,signer,commit,rounds=1}) {
  const url=new URL(origin);
  if((url.protocol!=='https:' && !(url.protocol==='http:' && url.hostname==='127.0.0.1')) ||
    url.username || url.password || url.search || url.hash || url.pathname!=='/c6' ||
    !key || !signer || !/^[a-f0-9]{40}$/.test(commit) || !Number.isInteger(rounds) || rounds<1 || rounds>10) throw Error('PREVIEW_CONFIG_REQUIRED');
  async function request(path,method='GET',body,extra={}) {
    const response=await fetch(origin+path,{method,body,redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{'x-glo-preview-key':key,'content-type':'application/json',...extra}});
    if(!response.ok)throw Error(method+' '+path.replace(/[0-9a-f]{32}/g,'<case>')+' HTTP '+response.status);
    return response.json();
  }
  const info=await request('/engineering/profile');
  assert.deepEqual(info,{mode:'SYNTHETIC_ONLY',database:'glo_render_c6_stage',commit,providerEffects:false});
  for(const concurrency of [1,2,4]){
    for(let round=1;round<=rounds;round++){
      const cases=await Promise.all(Array.from({length:concurrency},()=>request('/engineering/cases','POST')));
      const times=await Promise.all(cases.map(async({key:id})=>{
        const now=Math.floor(Date.now()/1000);
        const invoice=JSON.stringify({id:'evt_'+id,type:'invoice.paid',api_version:'2023-10-16',created:now,livemode:false,data:{object:{
          id:'in_'+id,subscription:'sub_'+id,customer:'cus_'+id,status:'paid',livemode:false,currency:'usd',amount_paid:9900,
          billing_reason:'subscription_cycle',lines:{data:[{type:'subscription',period:{start:now,end:now+2592000}}]}}}});
        const mac=createHmac('sha256',signer).update(now+'.'+invoice).digest('hex');
        async function timed(fn){const t=performance.now();await fn();return Math.round(performance.now()-t);}
        const pay=()=>timed(()=>request('/api/stripe/test-webhook','POST',invoice,{'stripe-signature':'t='+now+',v1='+mac}));
        const path='/engineering/cases/'+id;
        const [callMs,...webhookMs]=await Promise.all([timed(()=>request(path+'/call','POST')),pay(),pay()]);
        assert.deepEqual(await request(path),{status:'FINISHED',bookings:1,paidCycles:1,seconds:15000});
        return {callMs,webhookMs};
      }));
      console.log(JSON.stringify({concurrency,round,times}));
    }
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  await drive({origin:process.env.PREVIEW_ORIGIN,key:process.env.PREVIEW_KEY,signer:process.env.PREVIEW_INVOICE_SECRET,
    commit:process.env.PREVIEW_COMMIT,rounds:Number(process.env.PREVIEW_ROUNDS||1)});
}
