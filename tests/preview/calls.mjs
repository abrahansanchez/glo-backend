import {randomBytes, randomInt} from 'node:crypto';
import {ObjectId} from 'mongodb';
import {bindFixtureModels, fixture} from '../services/retellActionsHarness.js';
import {RetellBookingService} from '../../c6/services/voice/retell/BookingService.js';

export async function mountSyntheticCalls(app, connection) {
  if(connection.name!=='glo_render_c6_stage') throw Error('PREVIEW_DATABASE_REQUIRED');
  const db=connection.db;
  const harness=await bindFixtureModels(connection.useDb(connection.name));
  const cases=db.collection('preview_call_cases');
  const accounts=db.collection('billingcommercialaccounts');
  app.get('/engineering/profile',(_req,res)=>res.json({mode:'SYNTHETIC_ONLY',database:connection.name,
    commit:process.env.C6_BUILD_COMMIT,providerEffects:false}));
  app.post('/engineering/cases',async(_req,res)=>{
    const key=randomBytes(16).toString('hex');
    const owner=new ObjectId();
    await db.collection('barbers').insertOne({_id:owner,email:key+'@example.invalid',productType:'individual'});
    await accounts.insertOne({_id:key,businessId:String(owner),stripeCustomerId:'cus_'+key,stripeSubscriptionId:'sub_'+key,
      status:'ACTIVE',launchState:'STANDARD',paidCycles:0,includedRemaining:0,terms:{includedSeconds:15000}});
    await cases.insertOne({_id:key,status:'NEW'});
    res.status(201).json({key});
  });
  app.post('/engineering/cases/:key/call',async(req,res)=>{
    const key=req.params.key;
    const row=await cases.findOneAndUpdate({_id:key,status:'NEW'},{$set:{status:'STARTED'}});
    if(!row)return res.sendStatus(409);
    const call=await fixture(harness,{sequence:randomInt(2**46),BookingService:RetellBookingService});
    const auth=await call.authorize();
    const proposal=await call.service.prepare(auth,call.args);
    const confirm={proposalId:proposal.proposalId,confirmation:'AFFIRMATIVE'};
    for(let i=0;i<2;i++){
      if((await call.service.commit(auth,confirm)).status!=='BOOKED')return res.sendStatus(503);
    }
    const bookings=await call.models.Appointment.countDocuments({barberId:call.businessId});
    await cases.updateOne({_id:key},{$set:{status:'FINISHED',bookings}});
    res.json({bookings});
  });
  app.get('/engineering/cases/:key',async(req,res)=>{
    const row=await cases.findOne({_id:req.params.key});
    if(!row)return res.sendStatus(404);
    const account=await accounts.findOne({_id:row._id});
    res.json({status:row.status,bookings:row.bookings,paidCycles:account?.paidCycles,seconds:account?.includedRemaining});
  });
}
