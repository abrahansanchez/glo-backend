import {recordSweep} from '../hostedHealth.js';
import {AccountIdentity} from './AccountIdentity.js';import {AccountDeletion} from './AccountDeletion.js';import {providerIdentityVerifier} from './ProviderIdentity.js';import {AppleIdentityCredentials} from './AppleIdentityCredentials.js';import {TokenVault} from '../calendar/TokenVault.js';import {accountCloseoutRoutes} from '../../routes/accountCloseoutRoutes.js';
import {createAccountDeletionAdapters} from './AccountDeletionAdapters.js';
import {OwnerAppointmentPush,ownerExpoTransport} from '../messaging/OwnerAppointmentPush.js';
import {verifyAccountIndexes} from './AccountIndexes.js';
export async function mountAccountCloseout(app,{env=process.env,dependencies={}}={}){
 if(env.GLO_ACCOUNT_CLOSEOUT_ENABLED!=='true')return {enabled:false,reasonCode:'NOT_ENABLED'};
 if(env.GLO_ACCOUNT_DELETION_WORKER_ENABLED==='true'&&!dependencies.retentionPolicy)throw Error('DELETION_RETENTION_POLICY_REQUIRED');
 const Barber=dependencies.Barber||(await import('../../models/Barber.js')).default,connection=dependencies.connection||Barber.db,authenticate=dependencies.authenticate||(await import('../../middleware/authMiddleware.js')).protect;
 const audiences={google:JSON.parse(env.GLO_GOOGLE_IDENTITY_AUDIENCES_JSON||'[]'),apple:JSON.parse(env.GLO_APPLE_IDENTITY_AUDIENCES_JSON||'[]')},verifyIdentity=dependencies.verifyIdentity||providerIdentityVerifier({audiences});
 if(Object.values(audiences).some(values=>!Array.isArray(values)||values.length>20||values.some(v=>typeof v!=='string'||!v.trim()||v.length>512)))throw Error('IDENTITY_AUDIENCE_CONFIGURATION_REQUIRED');
 let credentials=dependencies.providerCredentials;
 if(!credentials&&env.GLO_APPLE_IDENTITY_PRIVATE_KEY&&env.GLO_IDENTITY_VAULT_KEYS_JSON){const keys=Object.fromEntries(Object.entries(JSON.parse(env.GLO_IDENTITY_VAULT_KEYS_JSON)).map(([k,v])=>[k,Buffer.from(v,'base64')]));credentials=new AppleIdentityCredentials({db:connection.db,vault:new TokenVault({keys,activeKeyId:env.GLO_IDENTITY_VAULT_ACTIVE_KEY}),verifyIdentity,clientId:env.GLO_APPLE_IDENTITY_CLIENT_ID,teamId:env.GLO_APPLE_IDENTITY_TEAM_ID,keyId:env.GLO_APPLE_IDENTITY_KEY_ID,privateKey:env.GLO_APPLE_IDENTITY_PRIVATE_KEY});}
 if(dependencies.allowNewAccounts!==undefined&&typeof dependencies.allowNewAccounts!=='boolean')throw Error('IDENTITY_CREATION_POLICY_REQUIRED');
 const identity=new AccountIdentity({connection,Barber,verifyIdentity,providerCredentials:credentials,secret:env.JWT_SECRET,newOwnerProduct:dependencies.newOwnerProduct,allowNewAccounts:env.GLO_DEDICATED_GOOGLE_ACCEPTANCE!=='true'&&dependencies.allowNewAccounts!==false,nonceTransforms:JSON.parse(env.GLO_IDENTITY_NONCE_TRANSFORMS_JSON||'{"google":"DIRECT","apple":"DIRECT"}')});
 if(dependencies.verifyIndexesOnly===true)await verifyAccountIndexes(connection.db);else await identity.ready();
 identity.providerAvailability={google:audiences.google.length>0,apple:audiences.apple.length>0&&!!credentials};
 // Deletion transports must be explicitly composed. There is no destructive
 // wildcard fallback and no worker activation merely from mounting routes.
 const deletion=new AccountDeletion({identity,adapters:dependencies.deletionAdapters||createAccountDeletionAdapters({identity,app:dependencies.resourceApp||app,providerCredentials:credentials,retiredBorrowedLine:dependencies.retiredBorrowedLine,endIndependentBilling:dependencies.endIndependentBilling,detachEngineeringCalendar:dependencies.detachEngineeringCalendar}),retentionPolicy:dependencies.retentionPolicy,exitPolicy:dependencies.exitPolicy});
 const routes=accountCloseoutRoutes({identity,deletion,authenticate});app.use('/api/account',routes.account);app.use('/api/auth',routes.auth);
 let ownerPush,pushTimer;
 if(env.GLO_OWNER_APPOINTMENT_PUSH_ENABLED==='true'){const Appointment=dependencies.Appointment||(await import('../../models/Appointment.js')).default;ownerPush=new OwnerAppointmentPush({db:connection.db,Barber,Appointment,provider:dependencies.ownerPushProvider||ownerExpoTransport({enabled:env.GLO_OWNER_PUSH_DISPATCH_ENABLED==='true'})});await ownerPush.ready();let running=false;if(env.GLO_OWNER_PUSH_WORKER_ENABLED==='true'){pushTimer=setInterval(async()=>{if(running)return;running=true;try{await ownerPush.tick();recordSweep('push',true);}catch{recordSweep('push',false);}finally{running=false;}},30000);pushTimer.unref();}}
 const deletionWorker=env.GLO_ACCOUNT_DELETION_WORKER_ENABLED==='true',identityWorker=env.GLO_IDENTITY_REVOCATION_WORKER_ENABLED==='true';
 let busy=false,timer;if(deletionWorker||identityWorker){timer=setInterval(async()=>{if(busy)return;busy=true;try{if(identityWorker)await identity.processUnlinks();if(deletionWorker)await deletion.tick();recordSweep('closeout',true);}catch{recordSweep('closeout',false);}finally{busy=false;}},30000);timer.unref();}
 app.locals.accountCloseout={identity,deletion,ownerPush};return {enabled:true,workerEnabled:deletionWorker,identityRevocationWorkerEnabled:identityWorker,ownerPushEnabled:!!ownerPush,googleIdentityConfigured:audiences.google.length>0,appleIdentityConfigured:audiences.apple.length>0&&!!credentials,stop:()=>{clearInterval(timer);clearInterval(pushTimer);}};
}
