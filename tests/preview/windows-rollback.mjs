import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import mongoose from 'mongoose';
import Stripe from 'stripe';
import {bindFixtureModels} from '../services/retellActionsHarness.js';
import {RetellBookingService} from '../../c6/services/voice/retell/BookingService.js';
import {createRetellRegistrationRepository} from '../../c6/services/voice/retell/RegistrationRepository.js';

assert.equal(process.platform,'win32');
let input='';
for await (const chunk of process.stdin) input+=chunk;
const {uri, invoice, confirmation, callId, appointmentId, owner, key, accountId,fixtureTime}=JSON.parse(input);
assert.match(uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/glo_render_c6_stage\?directConnection=true$/);
const connection=await mongoose.createConnection(uri,{serverSelectionTimeoutMS:5000}).asPromise();
let runtime;
try {
  const {models}=await bindFixtureModels(connection);
  const repository=createRetellRegistrationRepository({Model:models.Registration,now:()=>new Date(fixtureTime)});
  const binding=await repository.findByProviderCallId(callId);
  assert.equal(String(binding.businessId),owner);
  const booking=new RetellBookingService({repository,ProposalModel:models.Proposal,
    BarberModel:models.Barber,AppointmentModel:models.Appointment});
  assert.equal(String((await models.Appointment.findOne({barberId:owner}))._id),appointmentId);
  const replay=await booking.commit(binding,confirmation);
  assert.equal(replay.status,'BOOKED');
  assert.equal(replay.replayed,true);
  assert.equal(String(replay.appointmentId),appointmentId);
  assert.equal(await models.Appointment.countDocuments({barberId:owner}),1);
  const account=()=>connection.db.collection('billingcommercialaccounts').findOne({_id:accountId});
  assert.equal((await account()).paidCycles,1);
  assert.equal((await account()).includedRemaining,15000);
  runtime=fork(new URL('../../c6/main.mjs',import.meta.url),[],{env:{
    SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,C6_MONGO_URI:uri,C6_JWT_SECRET:key,
    C6_CURSOR_KEY:key,C6_STRIPE_SECRET_KEY:'sk_test_fixture',C6_BILLING_WORKER:'enabled',
    C6_STRIPE_WEBHOOK_SECRET:key,C6_STRIPE_PRICES:'{"individual":{"intro":"price_intro","standard":"price_standard"}}'
  }});
  const ready=Promise.race([once(runtime,'message').then(([msg])=>msg),
    once(runtime,'exit').then(()=>{throw Error('WINDOWS_RUNTIME_EXITED');})]);
  const {port}=await ready;
  const payload=JSON.stringify(invoice);
  const signature=new Stripe('sk_test_fixture').webhooks.generateTestHeaderString({payload,secret:key});
  const response=await fetch('http://127.0.0.1:'+port+'/api/stripe/test-webhook',{method:'POST',body:payload,
    headers:{'content-type':'application/json','stripe-signature':signature}});
  assert.equal(response.status,200);
  assert.equal((await account()).paidCycles,1);
  assert.equal((await account()).includedRemaining,15000);
  const ack=once(runtime,'message'),exit=once(runtime,'exit');
  runtime.send({type:'C6_DRAIN'});
  assert.equal((await ack)[0].type,'C6_DRAINED');
  assert.equal((await exit)[0],0);
  console.log('PASS native Windows recovered same appointment and invoice; replay left one appointment, one cycle, 15000 seconds');
} finally {
  if(runtime && runtime.exitCode===null)runtime.kill();
  await connection.close();
}
