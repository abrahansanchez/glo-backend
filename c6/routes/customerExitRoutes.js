import express from 'express';
import {randomBytes} from 'node:crypto';
import {accountErrorBody} from '../services/security/AccountErrors.js';

export function numberExitRoutes(service){
 const router=express.Router();
 router.use(express.json({limit:'4kb',inflate:false}));
 const run=op=>async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
   if(!req.user?._id)return res.status(401).json({code:'UNAUTHORIZED'});
   return res.json({data:await op(String(req.user._id),req)});
  }catch(e){return res.status(e.status||503).json(accountErrorBody(e.status?e.code:'EXIT_NUMBER_UNAVAILABLE',req.get('Accept-Language')));}
 };
 router.get('/',run(id=>service.overview(id)));
 router.get('/operations',run((id,q)=>service.lookup(id,q.get('Idempotency-Key'))));
 router.post('/requests',run((id,q)=>service.request(id,q.body,q.get('Idempotency-Key'))));
 router.use((_e,_q,r,_n)=>r.status(400).json({code:'INVALID_REQUEST'}));
 return router;
}

export function mountExitRecoveryPage(app,{accountAccess=false,requestIntake=false,pathPrefix=''}={}){
 if(!['','/walkthrough','/c6'].includes(pathPrefix)&&! /^(?:\/c6)?\/r\/[A-Za-z0-9_-]{43}$/.test(pathPrefix))throw Error('EXIT_RECOVERY_PATH_SCOPE_INVALID');
 app.get('/leave-glo',(_req,res)=>{
  const nonce=randomBytes(24).toString('base64');
  res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Robots-Tag':'noindex, nofollow',
   'Content-Security-Policy':`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`});
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Leave Glō</title></head><body>
 <main><h1>Leave Glō</h1><p>Deleting the Glō app from your phone does not cancel your subscription, turn off call forwarding, release your Glō number, or delete your account. You can finish those steps under Leave Glō or return through this recovery link.</p>
 <h2>Turn off forwarding</h2><p>Use the disable-forwarding instructions from the carrier that owns your original line. Do not change conditional forwarding or voicemail unless instructed. Glō cannot turn off your carrier forwarding from here. If helpful, call your original line from another phone to check that it rings. No keypad code is required by Glō.</p>
 <h2>Assigned Glō number</h2><p>Your original carrier number stays with your carrier. A Glō destination is separate. Do not treat cancellation as a release or transfer. Update any listing that uses a Glō number you no longer plan to keep.</p>
 ${accountAccess?`<h2>Recover your account status</h2>
 <form id="login"><label>Email <input name="email" type="email" autocomplete="username" required></label>
 <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
 <button type="submit">Sign in to read status</button></form>
 ${requestIntake?`<h2>Check a deletion receipt</h2><p>Paste the private receipt saved when you requested deletion. It can be used without a signed-in session. Keep it private.</p>
 <form id="receipt"><label>Private receipt <input name="statusReceipt" type="password" autocomplete="off" required></label>
 <button type="submit">Check status</button></form>`:''}<p id="result" role="status" aria-live="polite"></p>
 <script nonce="${nonce}">
 const form=(id,fn)=>document.getElementById(id)?.addEventListener('submit',async event=>{
  event.preventDefault();const f=event.currentTarget,out=document.getElementById('result');const body=Object.fromEntries(new FormData(f));
  f.reset();out.textContent='Checking…';try{out.textContent=await fn(body);}catch{out.textContent='Status could not be verified. No change was made.';}
 });
 const prefix=${JSON.stringify(pathPrefix)};
 const edgeHeaders=prefix==='/walkthrough'?{'ngrok-skip-browser-warning':'true'}:{};
 const post=async(path,body)=>{const r=await fetch(prefix+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store',credentials:'omit',redirect:'error'});if(!r.ok)throw Error();return r.json();};
 const date=value=>value?new Date(value).toLocaleString():'not confirmed';
 form('login',async body=>{
  const login=await post('/api/auth/login',body);
  if(typeof login.token!=='string')throw Error();
  const query=path=>fetch(prefix+path,{headers:{...edgeHeaders,Authorization:'Bearer '+login.token},cache:'no-store',credentials:'omit',redirect:'error'});
  const receiptRead=await query('/api/billing/exit-receipt');
  if(receiptRead.ok){
   const receipt=(await receiptRead.json()).data;
   if(receipt?.receiptId)return 'Receipt '+receipt.receiptId+'. Cancellation: '+receipt.state+
    '. Confirmed service end: '+date(receipt.confirmedServiceEndAt)+'. Service ended: '+(receipt.serviceEnded?'yes':'not yet')+
    (receipt.publicNumber?'. Original business line: '+receipt.publicNumber+'. Dedicated Glō destination: '+receipt.bridgeNumber:receipt.number?'. Assigned number: '+receipt.number:'')+
    (receipt.restoration?'. Direct ringing: '+receipt.restoration+
     (receipt.restorationEvidenceMode==='SIMULATED'?' (simulated)':receipt.restorationEvidenceMode==='UNCLASSIFIED'?' (evidence source unconfirmed)':''):'')+
    (receipt.release?'. Number: '+receipt.release.state+'. Hold deadline: '+date(receipt.release.deadline):'');
  }
  const read=await query('/api/account/exit-readiness');
  if(!read.ok)throw Error();const {data}=await read.json();
  let forwarding='';
  if(data.phone.forwardingInstructionsAvailable){
   forwarding=' Use your carrier’s disable-forwarding instructions for the original line.';
   const p=await query('/api/phone/setup');
   if(p.ok){
    const details=(await p.json()).data?.forwarding;
    if(details?.carrier==='T_MOBILE_US'&&details.mode==='UNCONDITIONAL'&&details.guidance?.disable?.enabled===true&&
       details.guidance.disable.command==='##21#')
     forwarding=' For T-Mobile unconditional forwarding, prepare ##21# on the original line and place the call yourself. Glō cannot confirm the result.';
   }
  }
  let requests='';
  if(${requestIntake}){
   const n=await query('/api/account/exit/number'),d=await query('/api/account/deletion');
   if(n.ok){
    const {operation}=(await n.json()).data;
    const labels={REQUESTED:'Request received',PENDING_RECONCILIATION:'Result pending',SIMULATED_TRANSFERRED:'Simulated transfer complete',
     SIMULATED_RELEASED:'Simulated release complete',SIMULATED_FAILED:'Simulated rejection confirmed'};
    if(operation)requests+=' Number: '+(labels[operation.status]||'Not confirmed')+'. No real provider completion.';
   }
   if(d.ok){const {data:status}=await d.json();if(status.status!=='NOT_REQUESTED')requests+=' Deletion: '+deletionCopy(status);}
  }
  return 'Cancellation: '+(data.billing.cancellationState||'not requested')+'. Confirmed end: '+date(data.billing.confirmedServiceEndAt)+
   '. Access boundary: '+date(data.billing.effectiveAccessEndsAt)+'. Service end recorded: '+(data.billing.serviceEndConfirmed?'yes':'not yet')+
   '. Forwarding: '+(data.phone.ownerReportedForwardingOff?'you reported forwarding off':'not reported off')+
   '. A number release or account deletion is not implied.'+forwarding+requests;
 });
 const deletionCopy=data=>{
  const labels={PENDING:'Requested',WAITING:'Waiting for review',PROCESSING:'Processing',COMPLETED:'Complete',UNKNOWN:'Result needs review',FAILED:'Needs review'};
  if(data.simulation&&data.status==='COMPLETED')return 'Simulated deletion complete. No real account was removed.';
  if(data.simulation&&data.status==='FAILED')return 'Simulated deletion rejected. No account was removed.';
  if(data.reasonCode==='NUMBER_DISPOSITION_PENDING')return 'Waiting for the original number request. No deletion or release has occurred.';
  if(data.reasonCode==='NUMBER_DISPOSITION_FAILED_REVIEW_REQUIRED')return 'The number request needs review before deletion can continue.';
  return (labels[data.status]||'not confirmed')+'. '+(data.accountRemoved===true?'Account removal confirmed.':'Account removal is not confirmed.');
 };
 form('receipt',async body=>{const {data}=await post('/api/auth/deletion/status',body);const off=data.turnOff;
  return 'Deletion: '+deletionCopy(data)+(off?' Turn off forwarding: '+(off.steps||off.commands||['Get setup help']).join(' → ')+(off.legacyRules?.length?' Earlier Glō rules: '+off.legacyRules.join(', '):''):'');});
 </script>`:'<p>Account-specific sign-in is not available on this recovery page yet.</p>'}
 </main></body></html>`);
 });
}
