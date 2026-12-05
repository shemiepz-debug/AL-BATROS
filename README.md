# Al-Batros v6 with real-time sync

## Before you start
- On every phone and browser that already holds data: Settings > Download backup. Keep the files.
- Keep a copy of whatever is deployed on Railway now, including any database, so you can roll back.
- If your current Railway service has its own server code or database, do NOT overwrite it. Create a second service to test first.

## Deploy on Railway
1. Put the contents of this folder at the root of the GitHub repository your service deploys from.
2. In the service, add a Volume with mount path /data. The server will not start without it.
3. Add the variables ADMIN_PASSWORD (8+ characters, new and private) and, if wanted, ADMIN_USER (default: admin).
4. Keep a single replica, then deploy. Check https://al-batros-production.up.railway.app/api/health

## First sign-in
1. Sign in as Admin on the phone with the most complete data and wait for "Synced".
2. Sign in on the other phones. Their records are added; if a record exists in both, the server copy wins.
3. Create staff accounts again under Add New Staff.

## Android APK
Copy public/index.html into the Capacitor web folder (usually www), then:
    npm install @capacitor/filesystem @capacitor/share
    npx cap sync android
and build the APK again. The APK connects to the Railway address above.

## Behaviour
- Works offline and syncs when the connection returns.
- If two devices use the same invoice number, the later one is renumbered. Check the number before sharing invoices made offline.
- If two devices edit the same record, the first to reach the server wins; the other is told to redo the change.
- Forgot the Admin password: set a new ADMIN_PASSWORD and ADMIN_RESET=1, deploy, then remove ADMIN_RESET.
- Daily copies of the database (14 days) are kept on the same Volume. Also download backups to somewhere else.
