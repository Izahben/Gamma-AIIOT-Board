# Run your own Gamma

## Settings: `app/config.json`

One file is used by the website, the Android app and the server. Everything in it is public.

```json
{ "projectUrl": "https://YOUR-PROJECT.supabase.co", "publishableKey": "sb_publishable_…", "backendUrl": "https://gamma.YOUR-NAME.workers.dev" }
```

If you change the Supabase project, also change its address in `app/_headers`.

## Supabase (accounts only)

* **Authentication → URL Configuration → Site URL**: your Gamma address, so confirmation and password reset links open the app. Add the same address with `/**` under Redirect URLs.
* **Confirm email**: Supabase's built-in email is meant for testing. It is limited to a few messages an hour and may only
  reach members of your Supabase team. Before inviting other people, either set up your own SMTP sender or turn
  "Confirm email" off.
* No tables are needed.

## Server (Cloudflare)

```
cd cloud
npm install
npm test
npx wrangler login
npm run deploy
```

AI works without keys through Workers AI (free daily allowance, shared by all users; each account is limited to 200
messages a day, change it with the `AI_DAILY_LIMIT` variable). To put another provider first:
`npx wrangler secret put AI_PROVIDERS` with `[{"name":"groq","baseUrl":"https://api.groq.com/openai/v1","key":"…","model":"…"}]`.

Try it without a board: `npm run dev`, then `node tools/sim-board.js http://localhost:8787`.

## Android app

GitHub builds and publishes it on every push to `main` (`.github/workflows/build.yml`). Android only installs an update
signed with the same key, so add your signing key once, under *Settings → Secrets and variables → Actions*:
`ANDROID_KEYSTORE_BASE64` and `ANDROID_KEYSTORE_PASSWORD` (key alias `gamma`). Keep a backup of the key.

**How installed apps stay current**

- *Screens* (everything in `app/`): every push to `main` publishes `Gamma-screens.zip` with a signature made with the
  same key. Installed apps check when opened (at most hourly), verify it, and use it from the next start or when the
  user taps Refresh. Screens that fail to start three times are dropped. Nothing to do on your side.
- *The Android part* (`android/`): raise `versionCode` and `versionName` in `android/AndroidManifest.xml`. Apps then
  show "Gamma x.y.z is available" with an Update button; Android asks the user to confirm.
- If new screens call something new in the Java code, raise `NATIVE_LEVEL` in `Updates.java` and `MIN_NATIVE` in
  `scripts/build_screens.py` together, so older apps wait for the new APK.

## Firmware

`cd firmware && pio run` builds it and refreshes `app/firmware/`, which is what the app flashes. Commit those files and
deploy. Set your server in `DEFAULT_HOST` (`firmware/include/config.h`); the app also sends it with the Wi-Fi details.
