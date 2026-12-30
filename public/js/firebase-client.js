import { FIREBASE_CONFIG, isFirebaseConfigured } from './firebase-config.js';

let services = null;
let loadingPromise = null;

export async function getFirebaseServices() {
  if (!isFirebaseConfigured()) return null;
  if (services) return services;
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    const [{ initializeApp }, authMod, fsMod] = await Promise.all([
      import('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js'),
      import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js'),
      import('https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js')
    ]);
    const app = initializeApp(FIREBASE_CONFIG);
    const auth = authMod.getAuth(app);
    const db = fsMod.getFirestore(app);
    if (new URLSearchParams(window.location.search).get('emulator') === '1') {
      authMod.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
      fsMod.connectFirestoreEmulator(db, '127.0.0.1', 8080);
    }
    services = { app, auth, db, authMod, fsMod };
    return services;
  })();
  return loadingPromise;
}
