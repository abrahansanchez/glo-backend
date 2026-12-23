import {isProviderDatabase} from '../hostedSignupScope.js';
import express from 'express';
import {createPublicKey} from 'node:crypto';
import {mountAccountCloseout} from './accountStartup.js';
import {providerIdentityVerifier} from './ProviderIdentity.js';
import {identityAcceptanceHttp} from './IdentityAcceptance.js';
import {AppleIdentityCredentials} from './AppleIdentityCredentials.js';
import {TokenVault} from '../calendar/TokenVault.js';
import {createProtect} from '../../middleware/authMiddleware.js';
import {createOwnerOnboardingHandlers} from '../ownerOnboardingStatus.js';
import {createOwnerProductSelection} from '../OwnerProductSelection.js';
import {getPremiumIndividualOnboarding,savePremiumProfile} from '../../controllers/premiumIndividualOnboardingController.js';

export const signupProfile='glo-independent-signup-c4';
export const signupDatabase='glo_independent_signup_c4';
export const signupHttpPort=4114;
export const signupMongoPort=64144;

const enabledPaths=new Map([
 ['GET',new Set(['/__local/health','/api/auth/providers','/api/account','/api/account/identities',
  '/api/account/preferences','/api/onboarding/status','/api/onboarding/completion','/api/phone/setup/premium-individual'])],
 ['PUT',new Set(['/api/onboarding/product','/api/account/preferences','/api/phone/setup/premium-individual/profile'])],
 ['POST',new Set(['/api/account/sign-out',...['apple','google'].flatMap(p=>
  ['challenge','cancel','complete'].map(action=>'/api/auth/providers/'+p+'/'+action))])]
]);

export async function mountSignupProfile({revision,connection,Barber,Assignment,Subscription,credentials,providerHttp=fetch,deviceJourney=false,closeout,hostedConnection}){
 if((deviceJourney?!isProviderDatabase(connection.name):connection.name!==signupDatabase) || (connection.host!=='127.0.0.1' && !(deviceJourney && hostedConnection===connection && isProviderDatabase(connection.name))) ||
    [Barber,Assignment,Subscription].some(model=>model.db!==connection))throw Error('SIGNUP_DATABASE_SCOPE_INVALID');
 const {native,google,apple,appleKey,jwtSecret,vaultKey}=credentials;
 if(!/^[0-9a-f]{64}$/.test(revision)||!native.confirmed||google.cloudClientVerified!==true||
    google.cloudBundleId!==native.bundleId||google.cloudClientType!=='IOS'||google.cloudProjectId!==google.expectedCloudProjectId||
    google.audiences.length!==1||google.audiences[0]!==google.iosClientId||!google.iosClientId.endsWith('.apps.googleusercontent.com')||
    google.authorizedParties.length!==1||google.authorizedParties[0]!==google.iosClientId||google.flow!=='IOS_AUTHSESSION_PKCE'||
    google.pkceMethod!=='S256'||!google.redirectConfirmed||apple.clientId!==native.bundleId||apple.audiences.length!==1||
    apple.audiences[0]!==native.bundleId||!apple.keyId||!native.teamId||apple.nonceTransform!=='DIRECT'||google.nonceTransform!=='DIRECT'||
    Buffer.from(vaultKey,'base64').length!==32||typeof jwtSecret!=='string'||jwtSecret.length<32||
    createPublicKey(appleKey).asymmetricKeyDetails?.namedCurve!=='prime256v1')throw Error('SIGNUP_NATIVE_CONFIGURATION_INVALID');
 const http=identityAcceptanceHttp(true,providerHttp);
 const audiences={google:[google.iosClientId],apple:[apple.clientId]};
 const verifyIdentity=providerIdentityVerifier({audiences,authorizedParties:{google:[google.iosClientId]},http});
 const providerCredentials=new AppleIdentityCredentials({db:connection.db,verifyIdentity,clientId:apple.clientId,
  teamId:native.teamId,keyId:apple.keyId,privateKey:appleKey,vault:new TokenVault({keys:{signup:Buffer.from(vaultKey,'base64')},activeKeyId:'signup'}),http});
 providerCredentials.clientSecret(); // Check signing locally before advertising Apple.
 const env={GLO_ACCOUNT_CLOSEOUT_ENABLED:'true',ENABLE_NEW_INDIVIDUAL_ONBOARDING:'true',JWT_SECRET:jwtSecret,
  GLO_GOOGLE_IDENTITY_AUDIENCES_JSON:JSON.stringify(audiences.google),GLO_APPLE_IDENTITY_AUDIENCES_JSON:JSON.stringify(audiences.apple)};
 const app=express(),authenticate=createProtect({BarberModel:Barber,secret:()=>jwtSecret});
 app.disable('x-powered-by');
 app.use((q,r,next)=>{
  r.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
  const deletionRoute=deviceJourney&&closeout&&(
   (q.path==='/api/account/deletion'&&['GET','POST'].includes(q.method))||
   (q.method==='POST'&&(['/api/account/reauthenticate','/api/auth/deletion/status'].includes(q.path)||
    /^\/api\/account\/identities\/(apple|google)\/challenge$/.test(q.path))));
  if(!deletionRoute&&!enabledPaths.get(q.method)?.has(q.path))return r.status(404).json({code:'SIGNUP_ROUTE_NOT_EXPOSED'});
  return next();
 });
 app.use(express.json({limit:'24kb'}));
 app.use((q,r,next)=>{
  if(q.path.endsWith('/complete') && q.body?.entryMode!==undefined && q.body.entryMode!=='owner')
   return r.status(400).json({code:'OWNER_ACCOUNT_REQUIRED'});
  return next();
 });
 const runtime=await mountAccountCloseout(app,{env:{...env,...(deviceJourney&&closeout?{GLO_ACCOUNT_DELETION_WORKER_ENABLED:'true',GLO_OWNER_APPOINTMENT_PUSH_ENABLED:'true',GLO_OWNER_PUSH_WORKER_ENABLED:'true',GLO_OWNER_PUSH_DISPATCH_ENABLED:'true'}:{})},dependencies:{...(deviceJourney?closeout:{}),connection,Barber,authenticate,
  verifyIdentity,providerCredentials,allowNewAccounts:true,newOwnerProduct:'individual'}});
 const onboarding=createOwnerOnboardingHandlers({Barber,Assignment,Subscription,env,identitySetupOnly:true});
 app.get('/api/onboarding/status',authenticate,onboarding.resume);
 if(onboarding.completion)app.get('/api/onboarding/completion',authenticate,onboarding.completion);
 app.put('/api/onboarding/product',authenticate,createOwnerProductSelection({Barber,Subscription,env}));
 app.get('/api/phone/setup/premium-individual',authenticate,getPremiumIndividualOnboarding);
 app.put('/api/phone/setup/premium-individual/profile',authenticate,savePremiumProfile);
 app.get('/__local/health',async(_q,r)=>{
  try{await connection.db.command({ping:1});return r.json({profile:signupProfile,revision,database:signupDatabase,
   features:{appleSignup:runtime.appleIdentityConfigured,googleSignup:runtime.googleIdentityConfigured,providerAccountCreation:true,
    independentBusinessSetup:true,returningSignIn:true,dashboard:false,billing:false,calendar:false,voice:false,numbers:false,
    carrierActions:false,sms:false,push:false,deletion:false},status:'READY'});}
  catch{return r.status(503).json({profile:signupProfile,revision,status:'DATABASE_UNAVAILABLE'});}
 });
 return {app,stop:runtime.stop};
}
