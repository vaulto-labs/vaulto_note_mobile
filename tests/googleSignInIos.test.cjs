const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('Google sign-in on iOS has its client id and the URL scheme Google returns to', () => {
  const hook = read('src/hooks/useGoogleOAuth.ts');
  const id = hook.match(/IOS_CLIENT_ID = '([\w-]+)\.apps\.googleusercontent\.com'/)?.[1];
  assert.ok(id, 'the iOS client id is set');
  assert.match(hook, /iosClientId: IOS_CLIENT_ID/);
  const scheme = `com.googleusercontent.apps.${id}`;
  assert.ok(read('ios/VaultoNote/Info.plist').includes(`<string>${scheme}</string>`), 'Info.plist');
  const { infoPlist } = JSON.parse(read('app.json')).expo.ios;
  assert.ok(infoPlist.CFBundleURLTypes.some((type) => type.CFBundleURLSchemes.includes(scheme)), 'app.json (prebuild)');
  // A code is accepted by the auth server only for a client of the same project.
  const web = JSON.parse(read('eas.json')).build.production.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID;
  assert.equal(id.split('-')[0], web.split('-')[0]);
});

test('closing the Google window is a cancel, not "No server auth code"', () => {
  const hook = read('src/hooks/useGoogleOAuth.ts');
  const cancelled = hook.indexOf("userInfo.type === 'cancelled') return null");
  assert.ok(cancelled > 0 && cancelled < hook.indexOf('No server auth code'));
});
