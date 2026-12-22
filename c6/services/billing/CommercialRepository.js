import {commercialError} from './CommercialPolicy.js';
export const commercialCollections=['billingcommercialaccounts','billinglaunchcapacity','billingusageevents','billingcallreservations','billingcommercialoutbox','billingbusinessidentities','billingusageholds'];
// Explicit provisioning only; startup does not create collections or indexes.
export async function provisionCommercial(db){for(const name of commercialCollections){if(!await db.listCollections({name}).hasNext())await db.createCollection(name);}await db.collection('billingcommercialaccounts').createIndex({businessId:1},{unique:true});await db.collection('billingcommercialoutbox').createIndex({status:1,createdAt:1});}
export function commercialDatabase(appDb,authorityDb){
 if(!authorityDb)return appDb;
 const target=name=>commercialCollections.includes(name)?authorityDb:appDb;
 return {collection:name=>target(name).collection(name),listCollections:(filter,options)=>target(filter?.name).listCollections(filter,options)};
}
export class CommercialRepository{
 constructor({db,client,appDb=db,shared=false}){this.db=db;this.client=client;this.appDb=appDb;this.shared=shared;}
 async transaction(fn){const session=this.client.startSession();try{let result;await session.withTransaction(async()=>{result=await fn({session,accounts:this.db.collection('billingcommercialaccounts'),capacity:this.db.collection('billinglaunchcapacity'),events:this.db.collection('billingusageevents'),calls:this.db.collection('billingcallreservations'),outbox:this.db.collection('billingcommercialoutbox')});},this.shared?{readConcern:{level:'snapshot'},writeConcern:{w:'majority'}}:undefined);return result;}finally{await session.endSession();}}
 async account(businessId){return this.db.collection('billingcommercialaccounts').findOne({businessId});}
 async require(businessId){const a=await this.account(businessId);if(!a)throw commercialError('ACCEPTED_OFFER_REQUIRED');return a;}
}

export async function verifyCommercialPrerequisites(db,{startup=false}={}){
 for(const name of commercialCollections){if(!await db.listCollections({name}).hasNext())throw commercialError('COMMERCIAL_COLLECTION_REQUIRED');const indexes=await db.collection(name).indexes();if(indexes.some(i=>i.expireAfterSeconds!==undefined))throw commercialError('UNEXPECTED_COMMERCIAL_TTL');}
 const indexes=await db.collection('billingcommercialaccounts').indexes();if(!indexes.some(i=>JSON.stringify(i.key)==='{"businessId":1}'&&i.unique&&!i.sparse&&!i.partialFilterExpression))throw commercialError('COMMERCIAL_INDEX_REQUIRED');
 if(startup){
  const required=[['idempotencykeys',{barberId:1,scope:1,key:1},true],['billingcommercialoutbox',{status:1,createdAt:1},false],
   ['subscriptions',{stripeSubscriptionId:1},true],['phonenumberassignments',{barberId:1,role:1},true]];
  for(const [name,key,unique] of required){
   if(!await db.listCollections({name}).hasNext())throw commercialError('COMMERCIAL_COLLECTION_REQUIRED');
   if(!(await db.collection(name).indexes()).some(i=>JSON.stringify(i.key)===JSON.stringify(key)&&
      (!unique||i.unique&&!i.sparse&&!i.partialFilterExpression)))throw commercialError('COMMERCIAL_INDEX_REQUIRED');
  }
 }
}
