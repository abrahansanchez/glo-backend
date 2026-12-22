import './c6LinePolicyFixture.js';
﻿import test from 'node:test';
import assert from 'node:assert/strict';
import {ObjectId} from 'mongodb';
import {startHarness,mongoAvailable} from './retellActionsHarness.js';
import {forwardingCloseout} from '../../c6/scripts/lib/c6ForwardingRelease.mjs';
import {forwardingPurchase} from '../../c6/scripts/lib/c6ForwardingPurchase.mjs';

test('clean offboarding frees only the source, then reconciles exact SID after hold and lost delete response',{skip:!mongoAvailable},async t=>{
 const h=await startHarness();t.after(()=>h.close());const db=h.connection.db;
 const owner=new ObjectId(),businessId=String(owner),assignmentId=new ObjectId(),providerSid='PN'+'1'.repeat(32);
 const serviceEnd=new Date('2026-12-16T23:12:12Z'),releaseAt=new Date(+serviceEnd+6*86400000);
 let time=serviceEnd,removed=false,dispatches=0;
 const phoneNumber='+12025550120',publicNumber='+12025550121',opts={simRef:'sim',carrier:'T_MOBILE_US',mode:'UNCONDITIONAL'};
 const binding={assignmentId,phoneNumber,publicNumber,providerSid,...opts};
 const job={_id:'sub_fixture',businessId,...binding,status:'SCHEDULED',strategy:'forward_existing',serviceEnd,releaseAt};
 const coll=n=>db.collection(n);
 await coll('journeynumberreleases').insertOne(job);
 await coll('phonenumberassignments').insertOne({_id:assignmentId,barberId:owner,role:'inbound_routing',provider:'twilio',phoneNumber,numberKey:phoneNumber,providerSid,status:'assigned'});
 await coll('billingcommercialaccounts').insertOne({businessId,status:'ENDED',stripeSubscriptionId:job._id,serviceEndsAt:serviceEnd,journeyLine:binding});
 const selected={strategy:'forward_existing',publicNumber,number:phoneNumber,optionId:'fixture'};
 await coll('journeynumberchoices').insertOne({_id:businessId,forwardingInventoryKey:phoneNumber,selected});
 await coll('c6forwardingpurchases').insertOne({ownerId:businessId,number:phoneNumber,publicNumber,providerSid,optionId:'fixture',marker:'Glo C6 fixture',state:'ROUTED'});
 const probe={ownerId:businessId,bridgeNumber:phoneNumber,publicNumber,providerSid,guided:true,direction:'restoration',state:'VERIFIED',ownerConfirmed:true,evidenceMode:'CARRIER_OBSERVED',...opts,outboundSid:'CA'+'2'.repeat(32)};
 await coll('journeylineprobes').insertOne({...probe,callId:probe.outboundSid});
 const accountSid='fixture-account',incoming='https://example.invalid/incoming';
 const line={accountSid,phoneNumber,sid:providerSid,friendlyName:'Glo C6 fixture',status:'in-use',voiceUrl:incoming,voiceMethod:'POST'};
 const client={api:{accounts:()=>({fetch:async()=>({sid:accountSid,status:'active'})})},incomingPhoneNumbers:sid=>({
  async fetch(){assert.equal(sid,providerSid);if(removed)throw Object.assign(Error(),{status:404,code:20404});return line;},
  async remove(){assert.equal(sid,providerSid);dispatches++;removed=true;throw Error('lost response');}
 }),availablePhoneNumbers:()=>({local:{list:async()=>[{phoneNumber:'+12025550122'}]}})};
 client.incomingPhoneNumbers.list=async()=>[];
 const worker=forwardingCloseout({db,mongo:h.connection.getClient(),client,accountSid,incoming,protectedNumbers:[],now:()=>time});
 const purchase=forwardingPurchase({db,client,accountSid,incoming,retained:'+12025550133',caller:'+12025550134'});
 const other=String(new ObjectId());
 await worker.tick();await assert.rejects(purchase.option(other,{publicNumber}),/BUSINESS_LINE_UNAVAILABLE/);
 await coll('accountdeletions').insertOne({accountId:businessId,status:'COMPLETED',product:'individual'});
 await coll('journeylineprobes').updateOne({ownerId:businessId},{$set:{ownerConfirmed:false}});
 await worker.tick();assert.ok((await coll('journeynumberchoices').findOne({_id:businessId})).selected);
 await coll('journeylineprobes').updateOne({ownerId:businessId},{$set:{ownerConfirmed:true}});
 await worker.tick();await worker.tick();
 assert.deepEqual((await coll('journeynumberchoices').findOne({_id:businessId})).closedForwardingSelection,selected);
 assert.ok((await purchase.option(other,{publicNumber})).optionId);
 await coll('journeynumberchoices').insertOne({_id:other,selected:{...selected,number:'+12025550122'}});
 assert.equal(dispatches,0);time=releaseAt;
 await coll('journeynumberreleases').updateOne({_id:job._id},{$set:{transferStatus:'ACTIVE'}});
 await worker.tick();assert.equal(dispatches,0);
 await coll('journeynumberreleases').updateOne({_id:job._id},{$unset:{transferStatus:''}});
 line.friendlyName='changed';await worker.tick();assert.equal(dispatches,0);line.friendlyName='Glo C6 fixture';
 await worker.tick();await worker.tick();await worker.tick();
 assert.equal(dispatches,1);assert.equal((await coll('journeynumberreleases').findOne({_id:job._id})).status,'RELEASED');
 assert.equal((await coll('journeynumberchoices').findOne({_id:other})).selected.publicNumber,publicNumber);
});
