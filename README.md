<p align="center">
  <img src="docs/media/header.svg" alt="Vaulto Note — Speak it. Keep it. Find it." width="100%">
</p>

<p align="center">
  <strong>Voice notes to text for Android and iPhone.</strong><br>
  Record, get text, search it, export it as Markdown. Transcribe on the phone or in the cloud. No account needed to start.
</p>

<p align="center">
  <a href="https://play.google.com/store/apps/details?id=com.vaultonotemobile&amp;referrer=utm_source%3Dgithub%26utm_medium%3Dreadme"><img src="https://img.shields.io/badge/Get_it_on-Google_Play-1769ff?style=for-the-badge&amp;logo=googleplay&amp;logoColor=white" alt="Get Vaulto Note on Google Play"></a>
  <a href="https://apps.apple.com/app/id6824942467"><img src="https://img.shields.io/badge/Download_on_the-App_Store-111111?style=for-the-badge&amp;logo=appstore&amp;logoColor=white" alt="Download Vaulto Note on the App Store"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-347354?style=for-the-badge" alt="GPLv3 license"></a>
  <a href="docs/PRIVACY.md"><img src="https://img.shields.io/badge/Read_the-Privacy_Architecture-253a56?style=for-the-badge" alt="Read the privacy architecture"></a>
</p>

<p align="center">
  <a href="#a-quick-look">See it</a> ·
  <a href="#what-you-can-do">Features</a> ·
  <a href="#local-or-cloud-your-choice">Local &amp; cloud</a> ·
  <a href="#build-and-explore">Build</a> ·
  <a href="CONTRIBUTING.md">Contribute</a> ·
  <a href="https://github.com/vaulto-labs/vaulto_note_mobile/issues">Feedback</a> ·
  <a href="https://vaultonote.com">Website</a>
</p>

**On Android, cloud transcription is on by default:** recordings go through Vaulto's servers to OpenAI. You can keep them on the phone after one download of a speech model (78–190 MB, depending on the phone):

- **Google Play version (1.0.133):** Settings → Voice & AI → turn on **Work without internet** and choose **Transcription only**. After the download, turn on **Only on this device**.
- **The code in this repository (next release):** Settings → More settings → Voice & AI → Where AI works → **Only on this device**. The app then offers the download. To get speech without the larger AI model, open **AI on this device** on the same screen.

The iPhone version in the App Store asks before it sends anything to the cloud. In the next release, nothing from the iPhone goes to OpenAI or Anthropic: AI runs on the phone, or on Vaulto's own models if its server has them. The iPhone app is not yet in the App Stores of EU countries and mainland China.

## A quick look

<p align="center">
  <img src="docs/media/app-tour.gif" alt="Animated screenshot tour: capture a voice note, prepare offline models, find tasks and reminders, and ask your notes." width="880">
</p>

*This is an animated tour of real app screenshots, not a live recording or a speed benchmark. Screens were captured in Android release 1.0.87 and may differ from the latest release. AI output in these screens was generated on the device. [Media provenance and regeneration](docs/media/README.md).*

Record an idea while it's fresh. Turn the transcript into something you can use later: a clearer note, a checklist, a reminder, or an answer from your saved notes.

<table>
  <tr>
    <td align="center"><strong>Capture a thought</strong></td>
    <td align="center"><strong>Take it offline</strong></td>
    <td align="center"><strong>Turn it into action</strong></td>
  </tr>
  <tr>
    <td><img src="store/google-play/en/01_voice-to-text_1080x1920.png" alt="Real Android voice recording screen" width="270"></td>
    <td><img src="store/google-play/en/02_works-offline_1080x1920.png" alt="Downloaded speech and AI models, with airplane mode enabled" width="270"></td>
    <td><img src="store/google-play/en/04_tasks-reminders_1080x1920.png" alt="Tasks extracted from a note with reminder buttons" width="270"></td>
  </tr>
</table>

## What you can do

| Capture | Make it useful | Keep it yours |
| --- | --- | --- |
| Record and transcribe voice notes | Clean up, summarize, or restructure text | Use local notes without creating an account |
| Start from a widget or Quick Settings tile | Extract tasks and set reminders | Run Whisper and Qwen on the phone |
| Share text, links, and audio into Vaulto | Ask questions across saved notes | Choose optional end-to-end encrypted sync |
| Import Markdown, text, or Google Keep exports | Keep AI edits as versions | Export notes as Markdown |

**In the next release (already in this code):** say "Shopping list: milk, bread, eggs", "Add cheese", or "Remind me tomorrow at nine to call Mom", and the phone does it by its own rules, without AI, an account, or a connection once the words are recognized. These rules know English and Russian. Recordings and drawings are also saved while you make them, so the app can restore them if it closes unexpectedly. This has been tested on emulators and simulators, not yet on real phones.

Also includes meeting notes, tags, pinned notes, dark theme, tablet layouts, and a trash folder. See the [changelog](CHANGELOG.md) for release details.

## Local or cloud: your choice

**Local processing is free, with no monthly minute limit.** Download the speech and AI models once, then use on-device transcription and AI without an internet connection. Model downloads take storage, and speed and quality depend on the device and selected model. A model download needs internet access.

**The cloud is on by default on Android.** It gives you text without downloading a model. Recordings and the text you give to cloud AI go through Vaulto's servers to OpenAI; the drawing assistant uses Anthropic. With both models downloaded, **Only on this device** keeps transcription and AI on the phone. You get 10 free cloud minutes on Android without an account, 30 with a free one. Pro adds 500 cloud minutes a month and cloud AI without a monthly limit; the store shows the price before purchase. Sync is free with an account.

**Local AI does not mean the entire app is network-free.** Guest sessions, account features, model downloads, purchases, and enabled sync can contact services. End-to-end encryption of sync also does not make cloud AI inference end-to-end encrypted. [Read the data-flow explanation and inspect the implementation](docs/PRIVACY.md).

<p align="center">
  <img src="docs/media/data-flow.svg" alt="Data flow: Whisper and Qwen run locally; cloud AI, on by default on Android, receives input over HTTPS; E2EE sync uploads ciphertext." width="100%">
</p>

## Build and explore

This repository contains the React Native / Expo **mobile client**, including its native Android and iOS projects. The hosted backend is maintained separately. The app is published on [Google Play](https://play.google.com/store/apps/details?id=com.vaultonotemobile&referrer=utm_source%3Dgithub%26utm_medium%3Dreadme) and the [App Store](https://apps.apple.com/app/id6824942467).

Use a native development build: Expo Go cannot load the Whisper, llama, and custom native modules in this project.

```bash
git clone https://github.com/vaulto-labs/vaulto_note_mobile.git
cd vaulto_note_mobile
npm ci
cp .env.example .env
# Configure your development service endpoints in .env.
npm run android
```

Set up the Android SDK and JDK 17 before building. Exact tooling, configuration, backend dependencies, and iOS notes are in the [development guide](docs/DEVELOPMENT.md). Signed release builds require your own signing credentials; the official application's upload key is not part of this repository.

Run the existing checks:

```bash
npm test
```

### Where to look in the code

| Area | Implementation |
| --- | --- |
| Local speech recognition | [LocalWhisperService.ts](src/services/LocalWhisperService.ts) |
| Spoken lists, edits, and reminders without AI | [instantVoice.ts](src/utils/instantVoice.ts), [spokenReminder.ts](src/utils/spokenReminder.ts) |
| Restoring interrupted recordings and drawings | [recordingRecovery.ts](src/services/recordingRecovery.ts), [drawingCheckpointStore.ts](src/services/drawingCheckpointStore.ts) |
| Local AI and device-aware model selection | [LocalLLMService.ts](src/services/LocalLLMService.ts), [offlineMode.ts](src/services/offlineMode.ts) |
| Local note encryption | [encryption.ts](src/crypto/encryption.ts), [DatabaseService.ts](src/services/DatabaseService.ts) |
| Sync keys and encrypted payloads | [e2ee.ts](src/crypto/e2ee.ts), [SyncService.ts](src/services/SyncService.ts) |
| Android key backup | [KeyBackupModule.kt](android/app/src/main/java/com/vaultonotemobile/KeyBackupModule.kt) |
| Import and export | [notesTransfer.ts](src/services/notesTransfer.ts) |

## Feedback and contributions

Report a reproducible bug or suggest a use case through [GitHub Issues](https://github.com/vaulto-labs/vaulto_note_mobile/issues). Include the device, app version, local/cloud mode, and steps to reproduce. Use sample content instead of private notes. [Contribution guide](CONTRIBUTING.md).

For a security issue, use the private reporting route in [SECURITY.md](SECURITY.md).

## License and project status

The mobile client is open source under the **[GNU General Public License v3.0](LICENSE)** (`GPL-3.0-only`). Commercial use is allowed. Distribution of modified versions carries source and same-license obligations; see the license for the complete terms. Copyright © 2026 Dmitrii Rusanov and contributors.

The hosted service is maintained separately and is not included in this repository. [Third-party notices](THIRD_PARTY_NOTICES.md).

Whisper and Qwen model weights are downloaded from upstream projects and have their own licensing terms. They are not bundled in the repository; publishing the app source does not relicense dependencies or model weights.

---

<p align="center">
  <strong>Your thoughts belong to you.</strong><br>
  <a href="https://play.google.com/store/apps/details?id=com.vaultonotemobile&amp;referrer=utm_source%3Dgithub%26utm_medium%3Dreadme">Vaulto Note for Android</a> ·
  <a href="https://apps.apple.com/app/id6824942467">Vaulto Note for iPhone</a> ·
  <a href="https://vaultonote.com/privacy">Privacy policy</a> ·
  <a href="https://vaultonote.com">Website</a>
</p>
