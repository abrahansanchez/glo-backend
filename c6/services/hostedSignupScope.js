export const signupDatabase = 'glo_render_signup_test';
export const isProviderDatabase = name => name === 'glo_device_journey_c6' || name === signupDatabase;

export async function checkSignupScope(db, profile, env) {
  if (db.databaseName !== signupDatabase) return;
  const info = (await db.command({connectionStatus:1})).authInfo;
  const roles = info.authenticatedUserRoles;
  if (info.authenticatedUsers.length !== 1 || roles.length !== 1 ||
      roles[0].db !== signupDatabase || roles[0].role !== 'readWrite')
    throw Error('SIGNUP_DATABASE_ROLE_REQUIRED');
  if (profile?.origin !== 'https://glo-backend-yaho.onrender.com/c6' ||
      profile.voice?.inventory?.freshPurchaseEnabled !== true ||
      profile.voice?.inventory?.demoDedicated !== true ||
      profile.voice?.inventory?.verificationCallerAuthorized !== true ||
      env.C6_RELEASE_WORKER === 'enabled' || env.C6_PREVIEW_DRIVER_ENABLED === 'true' ||
      !/^[a-f0-9]{64}$/.test(env.C6_SIGNUP_INVITE_SHA256 || ''))
    throw Error('SIGNUP_ISOLATION_REQUIRED');
}
