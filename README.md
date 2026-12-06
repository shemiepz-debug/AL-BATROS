# Al-Batros v7 (real-time sync server + app)

## Railway setup (3 things, in this order)
1. Volume: right-click the project canvas > Volume > choose THIS service > mount path /data.
   A Volume cannot be created from code; it is a Railway setting.
2. Variables: add ADMIN_PASSWORD (8+ characters). Optional: ADMIN_USER (default admin).
3. Deploy. Open https://YOUR-ADDRESS/api/health  -> it must show "storage":"persistent".

## What the server does if something is missing (it no longer crash-loops)
- No ADMIN_PASSWORD, unwritable storage or unreadable database: the site stays up and shows a
  red "setup needed" page that says exactly what to fix. /api/health shows ok:false and the reason.
- No Volume at all: starts in TEST MODE (red banner, "storage":"temporary"). Data is erased on every deploy.
- Volume attached but not writable: setup page. Fix: add variable RAILWAY_RUN_UID = 0 and redeploy.
- A damaged database file is never overwritten. Daily copies backup-DATE.json (14 days) stay on the Volume.
- Forgot admin password: set ADMIN_PASSWORD to a new value and ADMIN_RESET=1, deploy, then remove ADMIN_RESET.

## App changes in v7
- Units: Carton, Bundle, KG, Liter (plus PCS, CTN, BOX, ROLL, SET) in Add Product and on every sale/purchase/quotation line.
- Live search: type in Customer / Supplier / Add product and matching records appear to tap.
- PDF Reports: preview, Share PDF and Download PDF only (no HTML export).

## Android APK
Copy public/index.html to the Capacitor web folder (www), then
  npm install @capacitor/filesystem @capacitor/share
  npx cap sync android
and rebuild.
