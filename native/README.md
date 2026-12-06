# Metivo native shell

The web app (https://app.metivo.io) inside an iPhone and Android app, for the
company's own use. It is a thin shell: it loads the live app, so every change
published to the web app shows in the native app without a new build.

This is step 1 of the native plan (wrap now, rebuild the screens natively when
Metivo is launched for other companies). Nothing here is used by the web app or
the server, and nothing here holds a secret.

## What it is and is not

- The shell loads `server.url` from `capacitor.config.json`. Capacitor's own
  documentation says loading an external address is meant for development, not
  for apps published in the stores. That is why this shell is for private
  distribution (TestFlight internal testers, Google Play internal testing),
  not a public store listing. A public app is step 2.
- Sign-in happens inside the shell on the sign-in service's own page (allowed in
  `allowNavigation`). Passkeys may not work there; a password with an
  authenticator app does.
- Google does not allow its sign-in inside an app's web view, so connecting
  Gmail or Google Drive is done once in a normal browser, not in the shell.
- Taking photos uses the phone's own camera sheet through the web app; no plugin
  is needed for that. Push notifications are not set up yet.
- `www/offline.html` is shown when there is no signal.

## Building (on a Mac, with Node 24 or newer)

    cd native
    npm install
    npx cap add ios        # once: creates native/ios
    npx cap add android    # once: creates native/android
    npx cap sync

iPhone: `npx cap open ios`, choose the team (the Apple Developer account) under
Signing, then Product > Archive and upload to TestFlight.

Android: `npx cap open android`, then Build > Generate Signed App Bundle and
upload to Play Console > Internal testing.

The app id is `io.metivo.app`. Change it in `capacitor.config.json` before the
first `cap add` if another id is wanted; it cannot be changed after an app is
uploaded under it.
