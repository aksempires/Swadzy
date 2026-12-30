SWADZY FOOD DELIVERY — V3.5 PRODUCTION SETUP & MIGRATION GUIDE (HINGLISH)
=========================================================================

STEP 0: BACKUP ZAROOOR LEIN (MIGRATION SE PEHLE)
------------------------------------------------
Firebase Console -> Firestore Database -> Import/Export (ya apna data JSON export) se
saare existing collections (restaurants, menuItems, orders, coupons) ka backup le lo.

ROLLBACK PLAN (V3.4 PAR WAPAS KAISE JAYEIN):
- Cloudflare Dashboard -> Workers -> swadzy -> Deployments -> purana V3.4 deployment par "Rollback" click karo.
- Firebase Console -> Firestore Rules -> History tab me purana V3.4 rule restore karke Publish karo.

STEP 1: WORKER SECRETS SET KARO (CODE ME KABHI MAT DAALO)
---------------------------------------------------------
1. Firebase Console -> Project Settings -> Service Accounts -> "Generate new private key" download karo (JSON file).
2. Apna Superadmin password hash banao:
   node scripts/hash-password.mjs "ApnaStrongPassword123"
3. Cloudflare Worker secrets set karo:
   npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON   (JSON paste karo)
   npx wrangler secret put SUPERADMIN_EMAIL                (e.g. atulsingh.as4564@gmail.com)
   npx wrangler secret put SUPERADMIN_PASSWORD_HASH        (pbkdf2_sha256$100000$... paste karo)

STEP 2: FIRESTORE RULES & INDEXES DEPLOY KARO
---------------------------------------------
- Firebase Console -> Firestore Database -> Rules me `firestore.rules` paste karke Publish karo.
- `firestore.indexes.json` ke indexes deploy karo (`firebase deploy --only firestore:indexes`).

STEP 3: CLOUDFLARE WORKER DEPLOY KARO
-------------------------------------
   npx wrangler deploy

STEP 4: EXISTING RESTAURANTS MIGRATION
--------------------------------------
- Existing restaurants par default `markupEnabled: false` (0%) rahega jab tak Superadmin unka markup ON na kare.
- Naye restaurants jo `/admin.html` se add honge, unka `markupEnabled: true` (10% hidden markup) aur unique email/password login auto-create hoga.
