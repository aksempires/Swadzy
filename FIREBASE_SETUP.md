# Swadzy V4.0 — Firebase Setup Guide

## 1. Spark Plan Compatibility
Swadzy V4.0 works on the **100% Free Firebase Spark Plan** (no Blaze Cloud Functions required) because all trusted backend logic runs on your Cloudflare Worker using the Firebase Service Account REST API.

## 2. Web Client Config (`public/js/firebase-config.js`)
- Your existing public Firebase project config (`swadzy-food-delivery`) is preserved in `public/js/firebase-config.js`.
- To connect a different Firebase project, copy `public/js/firebase-config.example.js` to `public/js/firebase-config.js` and fill in your Firebase Web App values, or inject `window.__SWADZY_FIREBASE_CONFIG__`.

## 3. Enable Firebase Authentication
1. Firebase Console -> **Authentication** -> **Sign-in method** -> Enable **Email/Password** (used for customer registration/login; staff logins use Worker-issued Custom Tokens).

## 4. Deploy Firestore Security Rules & Indexes
1. Open **Firebase Console -> Firestore Database -> Rules**, paste `firestore.rules`, and click **Publish** (or run `firebase deploy --only firestore:rules`).
2. Deploy composite indexes:
   ```bash
   firebase deploy --only firestore:indexes
   ```

## 5. Service Account Key (For Cloudflare Worker Secret)
1. Firebase Console -> **Project Settings -> Service Accounts -> Generate new private key**.
2. Store the downloaded JSON **only** in Cloudflare Worker Secret `FIREBASE_SERVICE_ACCOUNT_JSON` (or local `.dev.vars`). Never commit it to Git.
