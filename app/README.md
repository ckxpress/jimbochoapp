# The phone app

義守書店 for Android and iPhone, made with [Capacitor](https://capacitorjs.com). It opens
the live site, https://justbooks.store, so a change to the site reaches the app
as soon as it is deployed. Only what is in this folder needs a new app version.

Both are made from the same `www/`. The phone's own part is in `android/` and
`ios/`.

## What the app adds

| | |
|---|---|
| Launch screen | `LaunchView.java`, or `LaunchScreen.storyboard` on an iPhone, draws 義守書店 at once, and the site's own loading screen takes over from it. Android's own launch screen before it is plain dark, with no logo. |
| Sign-in links | A link to the site's `/?…`, `/isbn/…` and `/@…` opens the app, invitations included. The sign-in email's link goes through Firebase's address first and so opens a browser; the page there has a button that passes the sign-in on to the app (`appLink` in `site/market.js`). |
| Barcodes | A photo's barcode is read on the phone, by Google's ML Kit or Apple's Vision. The site's button, and everything after it, is unchanged. |
| Saving | The FPS code goes to the photo album. The shelf file goes to Downloads, or on an iPhone to a folder the reader picks. A WebView does neither. |

`www/app.js` runs before the site's scripts and connects them to `Phone.java`
or `Phone.swift`.
The site's only code for the app is `appLink` in `site/market.js`.

## Building it for Android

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

## Building it for iPhone

You need a Mac with Xcode 26 or 27, and Node 24. Run `npm install` and `npm run sync`
in `app/`, then open `ios/App/App.xcodeproj`.

No Mac is needed for a version to give out: the workflow
`.github/workflows/ios-testflight.yml`, started by hand on GitHub, builds one,
signs it and sends it to TestFlight. It needs these repository secrets:

| | |
|---|---|
| `APPLE_TEAM_ID` | The ten characters shown under Membership details on developer.apple.com |
| `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_API_KEY` | A team key with the Admin role, made in App Store Connect under Users and Access → Integrations. The last is the whole text of its `.p8` file, which can be downloaded only once. |

Before the first run, register the App ID `store.justbooks.app` with Associated
Domains on developer.apple.com, and create the app in App Store Connect.

For links to the site to open the app by themselves, the site also has to name
the team, in `site/.well-known/apple-app-site-association`. Until it does, the
sign-in button works, since it uses the app's own `store.justbooks.app:` scheme.

## Testing it

`.github/workflows/android.yml` builds the app and runs `test/phone.mjs` on an
emulator for every pull request that changes this folder. To run it yourself,
install the debug build on an emulator or a phone, then `node test/phone.mjs`.
It clears the app's data on that phone.

`.github/workflows/ios.yml` does the same on an iPhone simulator, with
`ios/App/AppTests/PhoneTests.swift`.

## The Android signing key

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
