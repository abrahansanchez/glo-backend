import twilio from 'twilio';
import Stripe from 'stripe';
import assert from 'node:assert/strict';

const profile = JSON.parse(process.env.C6_PROVIDER_PROFILE);
const {inventory, keys} = profile.voice;
const stock = new Map([[inventory.caller, {phoneNumber:inventory.caller, accountSid:keys.accountSid, capabilities:{voice:true}}]]);
const offered = '+12025550187';
const numbers = sid => ({fetch: async () => {
  if(process.env.CALENDAR_REOPEN_TIMING==='1'){
    process.send({fixtureVoiceRead:true});
    await new Promise(resolve=>setTimeout(resolve,350));
  }
  return [...stock.values()].find(line=>line.sid===sid);
}});
numbers.list = async ({phoneNumber}) => stock.has(phoneNumber) ? [stock.get(phoneNumber)] : [];
numbers.create = async data => {
  assert.equal(data.phoneNumber, offered);
  assert.equal(stock.has(offered), false);
  stock.set(offered, {...data, sid:'PN'+'4'.repeat(32), accountSid:keys.accountSid, capabilities:{voice:true}});
  return stock.get(offered);
};
let inventoryReads=0;
const client = {
  availablePhoneNumbers: () => ({local:{list:async ({contains}) => {
    if(contains)return contains===offered.slice(2)?[{phoneNumber:offered}]:[];
    return [{phoneNumber:inventoryReads++===0?offered:'+12025550188'}];
  }}}),
  incomingPhoneNumbers:numbers,
  lookups:{v2:{phoneNumbers:phoneNumber => ({fetch:async () => ({valid:true,phoneNumber,countryCode:'US',lineTypeIntelligence:{type:'mobile',carrier_name:'T-Mobile'}})})}},
  chat:{v2:{credentials:sid => ({fetch:async () => ({sid,accountSid:keys.accountSid,type:'apn',sandbox:false})})}},
  calls:{create:async options => {
    assert.equal(options.to, '+12025550160');
    assert.equal(options.from, inventory.caller);
    return {sid:'CA'+'1'.repeat(32)};
  }}
};
const fakeTwilio = Object.assign(() => client, twilio);
const prices = Object.entries({indintro:7900,indstandard:9900,shopintro:19900,shopstandard:24900}).map(([key,unit_amount]) =>
  ({id:'price_'+key,unit_amount,active:true,currency:'usd',type:'recurring',livemode:false,recurring:{interval:'month',interval_count:1,usage_type:'licensed'}}));
let intent, subscription, retellRequest;
class Sandbox {
  constructor(key) {
    assert.equal(key,'sk_test_fixture');
    this.webhooks = new Stripe(key).webhooks;
    this.accounts = {retrieve:async () => ({id:profile.stripeAccountId})};
    this.prices = {list:async () => ({data:prices,has_more:false}),retrieve:async id => prices.find(p=>p.id===id)};
    this.customers = {create:async () => ({id:'cus_fixture'})};
    this.setupIntents = {create:async data => (intent={...data,id:'seti_fixture',client_secret:'fixture-only',status:'requires_payment_method'}),retrieve:async () => intent};
    process.on('message', m => {if(m?.fixtureCard === intent?.id && m?.fixtureCard) {
      intent.status='succeeded'; intent.payment_method='pm_fixture'; process.send({fixtureCardConfirmed:true});
    }});
    this.paymentMethods = {retrieve:async () => ({id:'pm_fixture',customer:intent.customer})};
    this.subscriptionSchedules = {create:async req => {
      assert.equal(subscription,undefined);
      const start=Math.floor(Date.now()/1000);
      subscription={id:'sub_fixture',schedule:'sched_fixture',customer:req.customer,status:'trialing',trial_start:start,
        current_period_start:start,trial_end:req.phases[0].trial_end,current_period_end:req.phases[0].trial_end,
        metadata:req.phases[0].metadata??req.metadata,items:{data:req.phases[0].items.map(item=>({price:{id:item.price}}))},livemode:false};
      process.send({fixtureSubscription:subscription});
      return {id:'sched_fixture',subscription:subscription.id};
    }};
    this.subscriptions={retrieve:async () => subscription};
  }
}
globalThis.fetch=async (url, opts) => {
  if(url==='https://oauth2.googleapis.com/token')return Response.json({access_token:'fixture',refresh_token:'fixture',token_type:'bearer',expires_in:3600,
    scope:['calendar.calendarlist.readonly','calendar.events','calendar.events.freebusy'].map(s=>'https://www.googleapis.com/auth/'+s).join(' ')});
  if(url==='https://openidconnect.googleapis.com/v1/userinfo')return Response.json({sub:'fixture',email:profile.calendar.principalEmail,email_verified:true});
  if(url==='https://www.googleapis.com/calendar/v3/users/me/calendarList/fixture')return Response.json({id:'fixture',summary:'Engineering',accessRole:'writer',timeZone:'UTC'});
  if(String(url).startsWith('https://www.googleapis.com/calendar/v3/calendars/fixture/events?')){
    const day=new Date(Date.now()+86400000).toISOString().slice(0,10);
    return Response.json({items:[{id:'known',status:'confirmed',start:{dateTime:day+'T15:00:00Z'},end:{dateTime:day+'T15:30:00Z'}}],nextSyncToken:'fixture'});
  }
  const id='fixture_call';
  if(url==='https://api.retellai.com/v2/register-phone-call'){
    retellRequest=JSON.parse(opts.body);
    if(new URL(process.env.C6_MONGO_URI).pathname==='/glo_render_signup_test'){
      const override=retellRequest.agent_override;
      const root='https://glo-backend-yaho.onrender.com/c6/api/voice/retell';
      const waiting=override?.retell_llm.general_tools.filter(t=>t.speak_during_execution===true);
      if(waiting?.length!==2||!['check_bundle_availability','commit_booking'].every(name=>waiting.some(t=>t.name===name&&t.speak_before_execution===false&&t.speak_after_execution===true)))throw Error('FIXTURE_TOOL_WAIT_BEHAVIOR_CHANGED');
      if(override?.agent.webhook_url!==root+'/events'||override?.retell_llm.general_tools.filter(t=>t.url?.startsWith(root+'/tools/')).length!==4)
        throw Error('HOSTED_CALLBACK_OVERRIDE_MISSING');
    }
    return Response.json({...retellRequest,call_id:id,call_status:'registered',call_type:'phone_call'});
  }
  if(url==='https://api.retellai.com/v2/get-call/'+id && retellRequest){
    return Response.json({...retellRequest,call_id:id,call_status:'ongoing',transcript_object:[{role:'agent',content:'Welcome to the fixture.'}]});
  }
  throw Error('Unexpected provider request');
};
export default import.meta.url.endsWith('?twilio') ? fakeTwilio : Sandbox;
