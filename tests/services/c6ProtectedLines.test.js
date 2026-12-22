import test from 'node:test';
import assert from 'node:assert/strict';
import {protectedLines} from '../../c6/services/phone/protectedLines.js';
import {bindJourneyLine,reconcileJourneyRelease} from '../../c6/services/phone/JourneyNumberRelease.js';
import {c6DeletionOptions} from '../../c6/scripts/lib/c6Deletion.mjs';
import {mountForwardingInventory} from '../../c6/scripts/lib/c6ForwardingInventory.mjs';
import {forwardingPurchase} from '../../c6/scripts/lib/c6ForwardingPurchase.mjs';
import {forwardingCloseout} from '../../c6/scripts/lib/c6ForwardingRelease.mjs';

const policy=process.env.C6_POLICY_PARITY_RUN==='yes'?protectedLines():{
  borrowedLine:'+12025550189',authorizedCaller:'+12025550188',purchaseExcludedSuffixes:['0189','0185','0186','0187']
};
const dbName='glo_device_journey_c6';
const origin='https://example.invalid/c6';
const assignment={phoneNumber:policy.borrowedLine,numberKey:policy.borrowedLine,provider:'twilio',providerSid:'PN'+'a'.repeat(32),status:'assigned'};
const owner={inboundRoutingNumber:policy.borrowedLine,inboundRoutingSid:assignment.providerSid,numberStrategy:'forward_existing'};
const db={databaseName:dbName,collection:()=>({findOne:async()=>assignment})};
const Barber={db:{name:dbName,db}};
const inventory=()=>mountForwardingInventory({}, {Barber,config:{destination:policy.borrowedLine,caller:policy.authorizedCaller,
  incoming:origin+'/api/voice/line-check/incoming'},origin,pin:{state:'VERIFIED',origin},client:{}});
test('configured borrowed line never enters dedicated forwarding, ordinary deletion or provider release',async()=>{
  process.env.C6_PROTECTED_LINES_JSON=JSON.stringify(policy);
  assert.equal((await bindJourneyLine(db,owner)).borrowedTestLine,true);
  await assert.rejects(inventory,/FORWARDING_SCOPE_INVALID/);
  assert.equal(await c6DeletionOptions({Barber,db}).retiredBorrowedLine({owner,assignment}),false);
  assert.equal(await reconcileJourneyRelease(db,'old-job',{}),assignment);
  const closeout=forwardingCloseout({db,protectedNumbers:[]});
  assert.deepEqual(await closeout.inspect({strategy:'forward_existing',phoneNumber:policy.borrowedLine}),{});
  const fakeDb={collection:()=>({findOne:async()=>null})};
  const client={incomingPhoneNumbers:{list:async()=>[]},availablePhoneNumbers:()=>({local:{
    list:async()=>policy.purchaseExcludedSuffixes.map(suffix=>({phoneNumber:'+1202555'+suffix}))}})};
  await assert.rejects(forwardingPurchase({db:fakeDb,client}).option('a'.repeat(24),{publicNumber:'+12025550129'}),/FORWARDING_INVENTORY_UNAVAILABLE/);
});
test('missing or incomplete private policy blocks the affected actions',async()=>{
  for(const raw of [undefined,'{}',JSON.stringify({...policy,purchaseExcludedSuffixes:[]})]){
    if(raw===undefined)delete process.env.C6_PROTECTED_LINES_JSON;else process.env.C6_PROTECTED_LINES_JSON=raw;
    assert.throws(()=>forwardingPurchase({db}),/PROTECTED_LINE_CONFIGURATION_REQUIRED/);
    await assert.rejects(inventory,/PROTECTED_LINE_CONFIGURATION_REQUIRED/);
    await assert.rejects(bindJourneyLine(db,owner),/PROTECTED_LINE_CONFIGURATION_REQUIRED/);
    await assert.rejects(c6DeletionOptions({Barber,db}).retiredBorrowedLine({owner,assignment}),/PROTECTED_LINE_CONFIGURATION_REQUIRED/);
    await assert.rejects(reconcileJourneyRelease(db,'old-job',{}),/PROTECTED_LINE_CONFIGURATION_REQUIRED/);
  }
});
