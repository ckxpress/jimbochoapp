# The phone app

義守書店 for Android, made with [Capacitor](https://capacitorjs.com). It opens
the live site, https://justbooks.store, so a change to the site reaches the app
as soon as it is deployed. Only what is in this folder needs a new app version.

The iPhone app is to be added here later, from the same `www/`.

## What the app adds

| | |
|---|---|
| Launch screen | `LaunchView.java` draws 義守書店 at once, and the site's own loading screen takes over from it. Android's own launch screen before it is plain dark, with no logo. |
| Sign-in links | A link to the site's `/?…`, `/isbn/…` and `/@…` opens the app, invitations included. The sign-in email's link goes through Firebase's address first and so opens a browser; the page there has a button that passes the sign-in on to the app (`appLink` in `site/market.js`). |
| Barcodes | A photo's barcode is read by Google's ML Kit, on the phone. The site's button, and everything after it, is unchanged. |
| Saving | The FPS code goes to the photo album, and the shelf file to Downloads. A WebView does neither. |

`www/app.js` runs before the site's scripts and connects them to `Phone.java`.
The site's only code for the app is `appLink` in `site/market.js`.

## Building it

You need Node 24, Java 21 and the Android SDK.

```bash
cd app
npm install
npm run sync          # after any change to www/ or capacitor.config.json
cd android
./gradlew assembleRelease -Pjustbooks.key=/path/to/test.properties
```

The app is then `app/build/outputs/apk/release/app-release.apk`. Raise
`versionCode` in `app/build.gradle` every time one is given out.

## Testing it

`.github/workflows/android.yml` builds the app and runs `test/phone.mjs` on an
emulator for every pull request that changes this folder. To run it yourself,
install the debug build on an emulator or a phone, then `node test/phone.mjs`.
It clears the app's data on that phone.

## The signing key

`test.properties` and `test.jks` sign the test version. They are kept out of
this repository, which is public, in the project's files under `app-signing/`.
A version signed with another key does not install over this one, and sign-in
links stop opening it.

`site/.well-known/assetlinks.json` names the key's fingerprint. The store
release will have another key: add its fingerprint to the list there.

## Before a store release

- The app ID, `store.justbooks.app`, can never change after the first release.
- Remove the test key's fingerprint from `assetlinks.json` once nobody uses the
  test version.
