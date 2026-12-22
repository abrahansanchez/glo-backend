export const accountIndexes=[
 ['accountidentities',{provider:1,subject:1},{unique:true}],
 ['accountidentities',{accountId:1,provider:1},{unique:true}],
 ['accountauthchallenges',{expiresAt:1},{expireAfterSeconds:0}],
 ['accountreauthgrants',{expiresAt:1},{expireAfterSeconds:0}],
 ['accountpreferences',{accountId:1},{unique:true}],
 ['accountdeletions',{accountId:1},{unique:true}]
];
export async function verifyAccountIndexes(db){
 for(const [name,key,options]of accountIndexes){const rows=await db.collection(name).listIndexes().toArray();if(!rows.some(row=>JSON.stringify(row.key)===JSON.stringify(key)&&!row.sparse&&!row.partialFilterExpression&&Object.entries(options).every(([k,v])=>row[k]===v)))throw Error('ACCOUNT_INDEX_REQUIRED');}
 return true;
}
export async function initializeAccountIndexes(db){for(const [name,key,options]of accountIndexes)await db.collection(name).createIndex(key,options);return verifyAccountIndexes(db);}
