import { FIREBASE_CONFIG, FIREBASE_REGION, isFirebaseConfigured } from './firebase-config.js';
let services = null;
export async function getFirebaseServices() {
  if (!isFirebaseConfigured()) return null;
  if (services) return services;
  const [{ initializeApp }, authMod, fsMod, fnMod, stMod] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js'),
    import('https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js'),
    import('https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js'),
    import('https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js')
  ]);
  const app = initializeApp(FIREBASE_CONFIG);
  const auth = authMod.getAuth(app), db = fsMod.getFirestore(app), functions = fnMod.getFunctions(app, FIREBASE_REGION), storage = stMod.getStorage(app);
  if (new URLSearchParams(window.location.search).get('emulator') === '1') {
    authMod.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    fsMod.connectFirestoreEmulator(db, '127.0.0.1', 8080);
    fnMod.connectFunctionsEmulator(functions, '127.0.0.1', 5001);
    stMod.connectStorageEmulator(storage, '127.0.0.1', 9199);
  }
  services = { app, auth, db, functions, storage, authMod, fsMod, fnMod, stMod };
  return services;
}
