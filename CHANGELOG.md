# Changelog

## [1.0.134] - 2026-12-30

### Changed
- iOS: nothing is sent to OpenAI or Anthropic. AI works on the phone with downloaded models; if Vaulto's server has its own models, they can be used too, and the app can be kept on the device in Settings → Voice & AI. The "Use cloud AI?" question is gone.
- Settings are split into short pages, and one choice of where AI works replaces the separate switches. The list of models offers two choices, with the rest behind "Other models".
- Recordings that waited for the speech model are transcribed on their own once it is downloaded.

### Fixed
- iOS: a slow or broken download of a model continues from where it stopped; it used to end in an error after an hour and start over.
- iOS: a recording interrupted by a crash or restart is offered back, and "Delete from device" erases unfinished recordings too.
- "Make a checklist: milk, bread" no longer leaves the words of the request above the items.

## [1.0.133] - 2026-12-28

### Added
- Settings → General: "Rate Vaulto" opens the app's page in Google Play or the App Store.
- iOS: the App Store's rating card may appear, with the same limits as on Android: after 4 transcribed notes on 2 different days, at most once in 120 days.

## [1.0.132] - 2026-12-28

### Fixed
- iOS: recordings made before an update of the app play, sync and transcribe again. iOS moves the app's folder on an update, and the app kept looking for the files in the old one. The files were never lost; deleting such a recording now deletes its file too.

## [1.0.131] - 2026-12-27

### Added
- iOS: before the first cloud AI request the app asks for permission, naming OpenAI and Anthropic and what each receives. "Not now" sends nothing and keeps the recording as audio.

### Fixed
- iOS: signing in with Google works again; it stopped with "failed to determine clientID".
- The Cloud AI setting says where recordings, note text and drawings are sent; it used to say they are processed on Vaulto servers.

## [1.0.130] - 2026-12-27

### Added
- Tap ink written during a recording to see what was being said and hear it from there.
- Drawing: "Handwriting language" in the page settings, for notes written in another language than the app's.

### Fixed
- Turning end-to-end encryption on or off always reads the whole account from the server first, also when another sync was just running: it could read only the newest changes, and after a restart recordings already sent were sent again.
- A note that starts with a version number ("v2.0 plan") is no longer taken for an encrypted one: without end-to-end encryption it stopped the sync of the whole account, and another phone could not open it (with the same server support).
- The trash opens quickly also with hundreds of deleted notes.
- A new note begun with its title: letters typed right after Enter are not lost while the keyboard moves on to the text.
- Text typed right after Enter in the title keeps the order of its first letters on a slow phone ("body" could become "obdy"), no longer stays in the title, and the end of the title is no longer copied into the text.
- Numbered lists keep their numbers on note cards, in the Markdown view and copy, in Markdown exports, and in the text sent to "Ask your notes" and voice commands; they used to turn into bullets.
- A recording deleted on this phone is deleted from the server by its own id (once the server supports it): a newer recording another device put in its place stays, and this phone gets it. The deletion is sent after a restart or without a connection too.
- A recording deleted while it was still being uploaded no longer comes back on other devices (with the same server support).
- A note restored from the trash gets back the sound that came from another phone, not only the recordings made here.
- A note deleted before its recording was downloaded to this phone, or with an older copy of it, no longer comes back from the trash without its sound: the server copy is erased only once the recording is in the trash, or when the note is deleted for good.
- When a restore from the trash was interrupted, emptying the trash no longer erases the recordings of the note already restored.
- A voice note edited on one phone while another phone deleted it now comes back everywhere with its recording, not only with its text.
- Turning sync off for a voice note and on again uploads its recording again, instead of leaving the only copy on this phone.
- If the app is closed while a recording is being deleted, the deletion is finished later, and a recording still shown in the note is not left as the only copy.
- Turning end-to-end encryption off, or moving to a new encryption key, no longer leaves recordings and the trash unreadable: everything on the phone is re-encrypted before the old key is deleted. If the phone runs out of space or the app is closed, the key stays and the next try goes on from there.
- Turning end-to-end encryption on or off no longer gets stuck with many recordings: it waits for them however long they take, and after an interruption sends only those not sent yet. If it stops while the app is open, it goes on by itself.
- A recording sent while the notes are syncing is no longer marked as unsent and sent again.
- Turning end-to-end encryption off no longer brings back deleted versions, and notes kept only on this phone stay only there.
- Turning end-to-end encryption off no longer gets stuck on protected notes: it asks first whether to remove their protection or keep them only on this phone. Deleting a note also deletes its versions from the server.
- Turning end-to-end encryption off no longer fails for good because of AI versions that older versions of the app left on the server when their note was deleted. They are removed first, only when the note is certainly deleted; if it is still in this phone's trash, the app asks to restore it or empty the trash.
- If another device edits a note while it is being deleted here, the note keeps its AI versions. A protected note is kept "only on this phone" only after its recording was opened to the end here, and a note protected at the last moment is asked about too.
- While turning end-to-end encryption off is not finished, Settings says so and lets you continue it, instead of offering "Turn on". Turning it on at that moment no longer replaces the key the remaining notes still need. Without a connection the app no longer goes back to encrypting in the meantime.
- When the phone has no room to finish turning end-to-end encryption off, the app says to free up space and goes on by itself afterwards, instead of showing the notes as locked and asking for the old passphrase.
- A synced recording that can no longer be opened on this phone is downloaded again when you play it, if the server has a copy that opens.
- Signing out with "Delete from device" makes sure the encryption key is gone: if the phone's key store refuses, it is tried again, and the app tells you only if that fails too.
- Resetting encryption without the old key keeps notes written on this phone that had not been synced yet.
- If turning encryption off is interrupted, notes and recordings open at once at the next start and the rest is re-encrypted in the background; a synced recording damaged on the phone is downloaded again first.
- After encryption is turned off on another device, a phone with nothing locked on it no longer asks for the old passphrase.
- A note protected while encryption is off, and so kept only on this phone, is no longer deleted when encryption is turned on from another device: it syncs again, encrypted.
- A sync that began just before encryption was turned off no longer sends a protected note or its recording unencrypted.
- While end-to-end encryption is still being set up, a note or AI version changed both here and on another device no longer loses the other device's text: it is kept as a local copy marked ↔.
- A paragraph with extra spaces inside it is no longer shown twice when it is edited here and on another device at the same time.

## [1.0.129] - 2026-12-26

### Added
- Settings → Export for Obsidian: all notes as a folder of Markdown files in one ZIP, with title, dates and tags as properties, transcripts, drawings as pictures linked from the text, and recordings and AI versions if you choose. A recording or drawing that cannot be added is named after the export. The folder opens as a vault in Obsidian; importing the ZIP back into Vaulto brings the notes' text, not the drawings and recordings. Protected notes are left out, and nothing is sent to a server.
- "Text and audio": playback speed 1×, 1.25×, 1.5× or 2× (remembered on this phone) and buttons for 10 seconds back and forward.

### Changed
- Less work at launch: notes are not read and decrypted a second time once the server confirms the encryption key, and the reminder and day-summary upkeep waits until the list is on screen.
- Without an account, the AI buttons say that signing in is free and offer it at once, or AI on this device, instead of ending in an error. The evening summary of the day is set only when it can be written, and a meeting recorded before signing in gets its notes after the sign-in.
- When the server is briefly unavailable, a recording gets one more quick cloud try before the phone's speech model takes over or it waits for a background retry. It is not charged twice.

### Fixed
- An open note now shows text that arrives for it: a transcript that was still being made when you went back, or an edit from another device. Typing over it no longer replaces that text; both are kept.
- The last letters typed just before switching to another version of a note are saved, and words typed after a transcript are still there when you come back from a version.
- Words typed into a new note in its first seconds are no longer lost or put in the wrong order when the phone is busy.
- On a busy phone, the automatic save no longer puts a slightly older copy of the note over the words you are typing.
- Words are no longer lost when you type for a while on a busy phone: a copy of the note from a few seconds earlier could replace them, also right after Undo and when leaving the note.
- Switching quickly between the original and an AI version on a busy phone no longer puts the text of one into the other.
- Letters typed just before switching to another version no longer erase a transcript, or an edit from another device, that arrives in the version you left; both are kept.
- Words typed without a pause while a transcript is being added to the note are no longer lost.
- On a busy phone, a transcript or an edit from another device that arrives while you type goes in beside your words; the paragraph being typed is no longer repeated or broken up.
- Typing inside a transcript that has just come in, or deleting a part of it, no longer adds the whole transcript to the note a second time.
- Choosing another version while a note with a list or checklist is still opening no longer replaces that version's text with the one shown before, and a transcript that arrives at that moment stays in the note.
- In a new note, lines typed after "- ", "1. " or "[ ] " before the editor has finished loading become items of that list.
- In a new note, a drawing made or text typed after Enter in the title before the editor has finished loading is kept.
- A recording deleted from a note is not downloaded back into it, and deleting a recording made on this phone keeps the audio that came from another one.
- Audio replaced on another device arrives on this one instead of the old copy being kept or sent back.
- After the connection drops in the middle of a recording's transfer, audio sync goes on by itself; it used to wait until the app was restarted. A slow transfer that is still moving is not cut off.
- Decrypted temporary copies of recordings left by an app that was closed while playing are removed at the next launch, and "Delete from device" erases all of them.
- When the phone has no space left, a note that could not be saved says so and keeps your text on screen, instead of looking saved. The app tries again a few times, then with your next edit or when you leave the note.
- Pinning a note, or editing its versions, no longer brings back an older text, and text typed while encryption is being turned on is kept.
- A recording larger than the server takes (64 MB) stays on this phone, and its note says so.
- A sign-in that fails on the network no longer hides the notes on this phone or removes the encryption key that reads them.
- Notes written before the app first reached the server come along when you sign in, instead of disappearing from the list. A move into the account that was interrupted is finished at the next launch.
- Text typed into an AI version while the app is syncing is no longer replaced by the server's copy of the older text.
- Editing a voice note that came from another phone no longer deletes its recording on every device, and such a note without text is no longer removed as empty. Update the app on all your phones: an older version still deletes the recording when the note is edited there.
- If automatic end-to-end encryption could not be set up (no connection, for example), notes and recordings now wait on the phone until it is, instead of syncing without it. Notes from other devices still arrive meanwhile.
- With end-to-end encryption, a checksum of the unencrypted recording is no longer sent to the server.
- When Android stops the editor's page under load, the note opens again by itself with its latest text instead of staying blank; after repeated failures there is a "Reload editor" button.
- A note restored from the trash keeps its recordings' place in the transcription queue, and a damaged queue no longer blocks new recordings.
- A short recording ("yes", "art") is no longer left out of a note because a longer word there contains it.
- A note edited after a sync with a device whose clock runs ahead no longer stays unsynced.
- When the same AI version was changed on two devices, the other device's text is kept as a local copy marked ↔. Copies of untitled notes get a readable title with the date.
- A note kept only on this phone no longer becomes protected after a restart.
- A long recording sent for cloud transcription on a slow connection is no longer cut off after 90 s and uploaded again: the wait grows with the file size.
- A shared audio file longer than the cloud takes at once (30 minutes or 25 MB) is transcribed on the phone when the speech model is downloaded; otherwise the note says why and offers the model, instead of a vague error. Such a file is not uploaded again.
- A recording the server cannot read as audio (a damaged or empty file, a format it does not take) is no longer uploaded again every time its note is opened. The note says why and keeps the recording; Retry still sends it.
- With your own AI provider key, a refused transcription request (a wrong key, model or address) is not taken for unreadable audio: opening the note tries it again, and the message says to check the provider settings, with the provider's reason.
- Exported notes no longer contain the phone's internal file paths of recordings: with recordings included, the text links to them inside the ZIP (recordings/…); otherwise the audio card is left out. Importing a ZIP (old or new) takes the text without audio cards.
- Sharing a large audio file (for example a 30 MB WAV) no longer runs out of memory and crashes the app at every launch: recordings are encrypted, decrypted and synced from file to file instead of whole in memory.
- Exports with recordings (the ZIP and Export for Obsidian) no longer run out of memory on long recordings. They are decrypted and written into the ZIP from file to file, and if one still cannot be added, the export says which notes' recordings are missing and why.
- An export with recordings no longer needs twice their size in free space: each recording is decrypted straight into the ZIP instead of into a temporary copy first. When the phone is out of space, the export says so (and suggests exporting without recordings) instead of reporting the recordings as unreadable.
- Importing a large ZIP (an export with long recordings, a Google Takeout archive with photos) no longer runs out of memory: only the notes' text files are read from it. A file that cannot be imported is named, notes left out (damaged, not saved) are counted, and an archive with more than 1000 notes is said to be imported in part.
- Exported notes keep pictures pasted from elsewhere: one stored in the note goes in as a file, one on the web as a link. A drawing that cannot be exported is named instead of being left out unsaid.
- An export with recordings also names recordings that have no file on this device (not downloaded yet). The export's ZIP stays for an hour for the app it was given to (it was deleted after a minute), each in a folder of its own; a title cut in the middle of an emoji no longer fails the export.
- "Send recording…" no longer runs out of memory on long recordings. The recording is decrypted from file to file, the note shows that it is being prepared, and a full phone, a locked key, a damaged file or a recording not downloaded yet is said in words. The copy given to the other app stays for an hour, so a slow upload is not cut off.
- After a fresh sign-in, the unlock result no longer reports fewer readable notes than the account has while the notes are still being downloaded.
- A recording in "Text and audio" whose file was lost plays the note's re-downloaded audio again, and only when its length matches the note's.

## [1.0.128] - 2026-12-22

### Changed
- The app opens faster again: repeated reads at launch decrypt only notes that changed, and the list fills in after the splash instead of holding it.
- Sync is lighter: each pass and the "not synced" counter read flags in the local database instead of decrypting every note, so syncing no longer slows the app down with many notes.

### Fixed
- The text of a shared or recorded audio always appears in the open note. On a busy phone the page could miss it: the note looked empty, Back saved it empty and typing replaced the transcript.
- A delayed editor update no longer reloads older text over newer typing. Empty notes report readiness on open.
- When sync retries conflicting text edits and receives the other device’s newer text, it keeps a local copy marked ↔ before retrying.
- A voice note synced from another device plays on this one: its recording button and player use the downloaded audio.
- An open note shows audio that sync downloads while it is open, without restarting the app.
- A recording that lands in a note the editor had already created (for example a second share soon after launch) keeps its audio and uploads it; notes affected earlier get their audio linked back and uploaded at the next launch.
- A version that cannot be decrypted is no longer counted as waiting to sync, so the counter does not stay at "still pending".

## [1.0.127] - 2026-12-21

### Added
- Daily reminder, if you want one: after your first note the list offers once to remind you tomorrow — in the morning, in the evening or at the same time. It opens the recorder, skips days you have already written something, and pauses itself after three unopened reminders, saying so. Back or a tap outside only puts the offer off; "No, thanks" ends it. Settings → Daily reminder.
- Summary of the day: on days with notes, one evening notification (20:30; later after evening notes, never after 22:00) opens the day's main points and open tasks. Settings → Summary of the day, next to the weekly summary.
- Under the first three notes with text, a quiet strip offers "Find tasks" and "Improve text". It goes away once either is used or it is closed, and hides while you type.
- Widget builder: the widget is saved as soon as it is built or changed, a change in words can be undone, and the preview shows your real calendar, rates and weather.

### Changed
- The app starts faster: notes are read once before the first screen and decrypted in one go, other screens load when first opened, and the splash no longer waits for the server or the store. The notes are drawn behind the splash, so there is no empty screen between the two.
- Encrypted notes open at launch even without a connection, using the key kept on this phone; a failed key request at launch no longer locks the phone.
- A long recording gets its text sooner and no longer freezes the app: it goes to cloud transcription before its encrypted copy is made, and recordings are encrypted, decrypted and synced off the UI thread.
- Task reminders ring at their exact time on Android 12 and later when "Alarms & reminders" is allowed. Where it is off (Android 14 and later), the app offers the setting after a reminder is set, at most once a month, and reminders set before are set again once it is allowed.
- With Cloud AI off, a recording says "Cloud AI is off" at once and is kept as audio; the background notification says "Saving recording…" instead of "Transcribing note…". Old recordings, Ask your notes and the note list follow the switch.
- A recording longer than the cloud minutes left says how long it is and how much is left, that nothing was spent and that the recording stays in the note, instead of "Free minutes used up".
- Error messages on the encryption and sync screens are plain and translated, instead of raw English server text.
- The home list says "Unlocking notes…" until your notes can be read, instead of showing a partial list that jumps when the rest arrives.
- Showing the recovery key on a phone without a screen lock asks you to confirm a warning first.

### Fixed
- A new note keeps every word: typing right after "New note" shows at once, nothing is lost when the editor takes over or on a quick Back, and typing no longer lands in the list's search box.
- The note status is right from the start and only about its own recordings: no "text isn't ready · Retry" flash while a recording is being transcribed, no "Transcribing…" in another note, and the first recording's text goes into a new note as soon as it arrives. Voice recordings → Transcribe closes the sheet so the result is visible.
- With Wi-Fi connected but no internet, the app no longer sits on the splash screen for minutes: it opens within about 12 seconds, and server requests give up instead of waiting forever.
- Guests: after half an hour in the background, transcription and widgets keep working: the guest session is renewed quietly as the same guest instead of asking to sign in, and a widget refresh never opens a sign-in prompt.
- A shared recording whose app was sent to the background right away gets its text and note at once, instead of only when the app is opened again.
- After "Turn on cloud AI", a recording's text, the end of "Transcribing…" and Improve come together.
- A recording whose app was killed right after its upload is retried under the same id, so it is neither charged twice nor turned into a second note.
- Voice cards of older notes show the recording's length again.
- Rate widgets show the pair asked for ("EUR to USD" is dollars per euro) and label it from the rate itself; widgets made with the pair the wrong way round are corrected.
- Widgets: rates, crypto, weather and news say "Data not available" when the server does not offer them, instead of loading forever, and start working once it does; a widget's title no longer promises data it cannot show; 2×1 shows the whole value; the clock fits one line on 2×2; a change in words keeps what the widget had; the change panel stays above the keyboard; widgets follow the app's language.
- Meetings and the editor tell a used-up allowance from other refusals: other errors are shown instead of silence or "no minutes".
- Trash: a drawing note is labelled "Drawing" instead of a blank card, days left are counted in calendar days with proper plural forms, and the last day reads "Erased later today".
- Language picker: the first tap picks a language even with the keyboard open, and the status bar follows the theme there.
- The "Find tasks / Improve text" strip keeps its close button on the same row on narrow phones.
- Arabic: reset warnings translated, lines starting with a Latin word read in the right direction; paywall minutes line corrected in Hindi, Arabic, Japanese and Chinese.
- Disable encryption: the button looks disabled until DISABLE is typed. Settings: the last rows scroll clear of the navigation bar.

## [1.0.126] - 2026-12-19

### Added
- Home-screen widgets you make yourself (Settings → Home-screen widgets, Android): describe one in words and the cloud AI builds it, or pick a template (countdown, habit, checklist, day plan, meetings, voice notes, pinned notes, clock…) with no AI at all. AI is used only to build it; only the description is sent, never notes. A request the widget cannot do (another app's inbox, for example) is said plainly instead of offering an empty widget.
- One widget fits every size: mini 2×1, small 2×2, medium 4×2 and large 4×4 in the launcher's list, and it adapts when resized; the app previews each size before you add it.
- Widgets with your notes: "My day" (tasks due today with the phone calendar's events), meetings with the open action items of the latest one, tasks you can tick on the home screen, recent, pinned and voice notes, counters. With end-to-end encryption they are updated while the app is open; privacy switches hide titles, protected notes and titles under the app lock.
- Exchange rates, crypto, weather and news widgets, fetched through the Vaulto server (nothing goes from the phone to the data providers); without a connection they keep the last values and their time.
- Handwritten note in one tap: long-press the app icon → "Handwritten note", or the pen button in the list's bottom bar on tablets (and on phones once a pen has been used). It opens a new note on a blank page.
- The first drawing explains the AI button once: circle the writing with the lasso and tap ✨ to solve, check, tidy up or translate it. In a protected or on-device note the assistant says up front that it reads the handwriting but cannot draw.
- Ask your notes on the phone: the answer streams in and can be stopped, says plainly when nothing was found, finds other word forms and abbreviations, and links common Russian and English words.
- "Words to recognize" (Settings → Voice & AI): names and terms passed to speech recognition as a hint, on the phone, in the Vaulto cloud and with Custom AI.
- Recording: a notice 30 seconds before the length limit, with "Continue as meeting", and the cloud minutes left shown before they run out.
- "Send audio recording" for a note; the ZIP export can include the audio, drawings are exported as PNG, and it reports anything it had to leave out.
- A recording cut off by the app being killed is offered back instead of being deleted a day later.
- Each recording says where its text is ("Transcribing…", "Waiting for network · audio saved", "Audio saved · no text yet", "No speech recognized · audio saved"…), and recordings left without text are transcribed in the background without opening their note.
- Settings → Feedback & support.
- The first, empty screen suggests what to say ("Buy milk, bread and eggs") and shows what comes back (English and Russian).
- After a first real voice note, the list offers once to put the record button on the home screen or in Quick Settings.
- After four notes on two different days, Google Play may show its rating card (at most once in 120 days).
- Turning on "Work without internet" also offers transcription alone (about 190 MB) next to the full download.

### Changed
- No more "Allow cloud AI?" questions: recordings and AI features use the Vaulto cloud right away, for guests, free and Pro alike. Settings → Voice & AI → "Cloud AI" turns it off (it replaces "Reset cloud AI permission"); then the phone's models are used if downloaded, otherwise the recording is saved as audio and goes once cloud AI is back on. Recordings that waited for the old question are transcribed on their own. Protected notes still never leave the phone.
- Android: a long transcription on the phone, or a long upload, keeps going when you leave the app, with a "Transcribing note… N%" notification; work Android stopped resumes in the background when you come back.
- Recording always starts at once: an on-device transcription pauses for it and finishes afterwards; a nearly finished one keeps its text.
- The first recording asks only for the microphone. Notifications are asked when you set a task reminder or turn on the weekly summary, with a short reason first.
- The paywall no longer promises what Pro does not give; sync is free.

### Fixed
- A sync pass could write its older copy of a note over an edit made in the meantime.
- Shared audio and just-saved recordings are no longer lost when the app is killed while storing them, a second share no longer replaces one not yet imported, and a voice note whose text had not come yet no longer vanishes.
- Text that arrives after you left the note now goes into the note, not only onto the recording.
- New guests: the session is prepared at start, so the first transcription no longer waits long or ends silently; sharing right after the first launch no longer ends in "Note not found"; Wi-Fi without internet saves the recording and retries instead of "Error".
- Sessions are renewed before they expire, without a stray "Session expired".
- Telegram voice messages (Ogg/Opus) can be shared to Vaulto. A shared file that cannot be read says why, and Vaulto no longer offers itself in its own share sheet.
- No "Record in one tap" offer over a note opened from Share.
- Meetings keep the parts that were transcribed when others fail; a retry sends only the missing parts.
- "New note" from the widget, the handwriting shortcut or a reminder for another note opens a new screen instead of reusing the open note; changing the font size or language no longer reopens a drawing or re-imports a share.
- Drawing: Close and Done stay on screen at every width, the first strokes after opening from a link are drawn, and on 600–850 dp tablets in portrait the colours and thicknesses move to a second row.
- Android 13 and later: recording keeps going with the screen off even when notifications are not allowed.
- Task reminders without a time ring at 9:00, not at midnight.
- AI checklists list each item once and only what the note says.
- Dictation: ordinary sentences after "Shopping list," no longer become a checklist, dictated instructions stay text, voice titles drop openings like "And so", and Find tasks keeps spoken times and dates while dropping doubtful ones.
- No "Transcribing… 0:13" clock behind the cloud AI permission question.
- Settings keeps its scroll position when the theme changes.
- A recording shared from another app without a usable file name is saved with its real audio type; before, a WAV or MP3 saved as ".m4a" failed in the cloud with "Could not transcribe the audio".

## [1.0.125] - 2026-12-16

### Fixed
- Android 13 and later: recording no longer fails with "Could not start recording" when notifications are not allowed. Recording with the screen off needs that permission, asked once; without it the app records while open.
- iPhone: cloud transcription and the voice agent work again. The server's AI provider is named in the permission dialog before anything is sent; without a connection, a downloaded speech model transcribes instead.
- Russian speech written out as Polish or Czech (language on Auto) is transcribed once more in your language.

### Changed
- No more "Changed · Undo" banner over the microphone after a voice edit: the change is on screen and the undo arrow at the top takes it back.
- Live text starts in the language you actually speak, learned from your recordings, rather than the phone's language.
- Android asks to download an offline speech language once, after a recording, instead of over it.

## [1.0.124] - 2026-12-16

### Added
- Recording goes on with the screen off or the app in the background, like a voice recorder. Android shows a "Vaulto is recording" notification while it runs; tapping it returns to the recording.
- Every voice note comes in clean: filler words and marked self-corrections are dropped, a dictated list becomes a checklist or bullets (with Undo), and "I bought tomatoes" ticks "Buy tomatoes". Works on every route, with no model or network. Settings → Clean up dictation (on by default). The recording keeps the words as heard.
- The drawing assistant learns which language you speak, so its live words start in the right language.

### Fixed
- A voice note recorded with the phone locked or in a pocket no longer comes out cut short.

## [1.0.123] - 2026-12-16

### Added
- Before a recording or note text goes to a cloud AI for the first time, the app asks for permission and names who processes it. Turning it down keeps the recording, ready to transcribe on the phone or later. Settings → "Reset cloud AI permission" asks again.

## [1.0.122] - 2026-12-15

### Changed
- Better on-device speech models: a new Small model makes about half the mistakes of Base in Russian at almost the same size. iPhones get Turbo, Small or Base (they run on the GPU); Android gets Small, Base or Tiny, since Turbo is many times slower than real time on a phone's processor. Android phones with 8 GB of memory and 8 cores can still pick Turbo, marked as possibly slow.
- With the language on Auto, a phrase recognised as a language that is none of your phone's (Russian with English names coming out as Ukrainian) is recognised once more in your language.
- iPhones keep the 5 best guesses while decoding speech on the device: fewer misheard words.
- Notes are recorded in mono at 64 kbps, like meetings: half the size, faster to upload and sync, same speech quality.
- Long meetings are transcribed in the cloud three parts at a time, so an hour comes back in about a third of the time.

### Fixed
- A transcript stuck repeating the same phrase over and over keeps one copy; "thanks for watching"-style subtitle phrases are removed from cloud transcripts too.
- Two recordings sent to the on-device model at once wait for each other instead of one failing.

## [1.0.121] - 2026-12-15

### Added
- AI assistant in the drawing editor: tap ✨ in the toolbar and say what you need, about the page or the lasso selection. It explains, solves, checks for mistakes, takes notes, makes task lists, labels, draws, finishes a sketch, tidies up, moves, recolors or erases, right on the page or into the note's text.
- Voice first: the assistant starts listening as soon as it opens and sends your request when you stop talking; say nothing and the mic closes by itself. Tap the listening line to type instead.
- Protected notes, offline mode and guests use the on-device model (text only); the cloud assistant needs an account.

## [1.0.120] - 2026-12-15

### Fixed
- The lasso keeps up with the pen: on Android the loop is drawn right under the pen or finger, like ink, and what it encloses is selected the moment you lift it, even on a full page. Before, the loop lagged and the app froze for a moment as the pen lifted.

## [1.0.119] - 2026-12-15

### Added
- Live text while you record: your words appear under the recorder as you speak, the last, still-uncertain words in gray. Recognition runs on the phone itself (Android 13+, iOS 17+), nothing is sent anywhere for it. The note still gets the full transcription after you finish; the live text is only a preview.

## [1.0.118] - 2026-12-09

### Changed
- Transcription and voice commands show a floating card above the microphone again, as before 1.0.113: a breathing waveform while speech turns into text, and for a voice command your request in quotes with a cancel button. The note no longer jumps down and back while it works.
- Fewer notices around recordings: no "Tap a sentence to hear it" banner, no "Transcribe on your device" dialog over the note (a quiet suggestion with Download instead), no "Word for word" or "Vaulto cloud" lines in the recorder.
- The version chip sits in the date row instead of its own row above the text.

### Fixed
- Audio plays only from a Play button; tapping a waveform or a player card no longer starts it.
- Checklist boxes, chips and recorder buttons have finger-sized touch targets.
- Notices never run off the screen with large text or long languages.

## [1.0.117] - 2026-12-01

### Fixed
- A task reminder no longer rings after its task is done: ticking the task, removing it from the checklist or deleting the note cancels the reminder.
- Setting a reminder for the same task again moves it instead of adding a second notification.

### Changed
- In "Tasks in this note", the bell shows which tasks already have a reminder; tap it again to cancel the reminder.

## [1.0.116] - 2026-11-30

1.0.114 and 1.0.115 were not published to Google Play on their own: their changes (listed below) ship in 1.0.116.

### Added
- Drawing: record while you write, then tap any ink to hear what was said at that moment; ink not yet written at the playing moment shows faint.
- Drawing: handwriting is read on the device (Android) — notes are found by handwritten words, the AI sees them, and the lasso turns writing into typed text.
- Drawing: insert a photo or the pages of a PDF to write on (PDF on Android).
- Drawing: share a drawing as a PDF or an image; copy ink between drawings.
- Lasso: resize and rotate the selection with its handles.

## [1.0.115] - 2026-11-30

The changes listed under 1.0.114 below, published under a new version number.

## [1.0.114] - 2026-11-30

### Changed
- Voice commands ("make a checklist", "rename it…") work right away: a new "Voice commands" switch in Settings (on by default) sets the microphone's mode in every note. Plain speech is still inserted as text; hold the mic to just dictate; the recorder's Dictate / Commands switch changes it for one note.
- Recordings from the home screen follow the Voice commands setting; audio shared from other apps is always inserted as plain text.
- Settings are simpler: Voice & AI comes first, the privacy card is a single "Privacy" row that expands, fewer descriptions, and a compact header appears when scrolling.
- The Models sheet shows quality and size only (no technical model names); models this device cannot run are hidden.
- Notices, hints and setting descriptions are much shorter in all 10 languages, with one term per idea ("device", transcription, checklist, version).
- The recorder no longer says "Vaulto cloud" on every recording; it names the route only when it is unusual (offline, on device, no speech model).

### Fixed
- "Transcribe" on a saved recording keeps the mode it was recorded in: a meeting or a held-mic recording is never run as a voice command.
- Tapping "Work without internet" while models download no longer cancels the download.
- A guest can choose a smaller speech-only download before anything is downloaded.
- The privacy row no longer breaks its title mid-word, and sizes like "148 MB" no longer split across lines.
- Without internet the recorder says once that text will come later, instead of four times.

### Accessibility
- Switch rows in Settings announce their on/off state once; section titles are headings; theme buttons are taller.
- New notices are read aloud by screen readers, and Undo and notices stay longer while a screen reader is on.

## [1.0.113] - 2026-11-26

### Fixed
- A voice note's transcription no longer loses its text when the AI adds topic tags to the original version (a race between two background writes could leave the original with only the tag line).
- "Add to note as checklist" no longer appends tasks that are already in the note; tasks the note already holds are marked "Already in the note" in the task review.
- Adding tasks to the note now shows an Undo.
- "Improve with AI" no longer overwrites a parallel result: every note-variant write runs one at a time, in call order.
- Compare lives in the version's own menu ("More options"); the version row is one calm button without the "2/2" counter that read like task progress.
- "Tasks" review is now also one tap away in typed notes, not only in voice notes.

### Fixed (added after code review)

- Every queued variant write is bound to the note it was issued for, and switching notes drops the queue: a write from note A can no longer land in note B.
- Dictation insertions, "Add tasks", and Undo now compose and check inside the write queue too (a write queued ahead can no longer be overwritten).
- Switching to the original reads the committed text, not the load-time snapshot.
- Compare only opens when the version switch actually succeeded.

## [1.0.112] - 2026-11-23

### Fixed
- On a first launch without internet (or while Google Play was slow) notes and recordings could not be saved. They now save at once and stay when the connection returns.
- The last words typed just before switching away from the app are no longer lost.
- A note restored from the trash keeps its date and its place in the list.
- Highlighter strokes stay visible in dark mode, and the marker looks the same while drawing as after.
- Switching the system theme no longer resets the drawing's position or hides the finger-drawing switch.
- The splash screen follows the theme chosen in the app.
- Text no longer jumps down when the recording button appears.

### Changed
- Search results show the line where the word was found.
- #tags are coloured inside a note too.
- Recordings with no speech show a flat line; the player shows the full length.
- Unlocking encrypted notes on Android is several times faster.
- Colour buttons are read out by name for screen readers.
- On tablets, a short list of notes is centred.

## [1.0.111] - 2026-11-20

### Added
- Tap ▶ next to a voice note's date to hear it with its text: tap any sentence to play from there.
- Tasks found in a recording show the words they came from, with a button to hear that moment.
- A "Tasks" button next to the date; versions you make by voice are named after what you asked.
- Settings answer "Does my recording leave the phone?" in one place.

### Changed
- The microphone always dictates. Editing a note by voice is a choice in the recorder's ⋯ menu.
- The recorder is one calm bar that shows where the recording is processed; it starts faster.
- Improve starts from the version you're reading; versions fit one row; Compare can compare with the source and step through changes, without Markdown symbols.
- A shorter note menu with one Share sheet; Ask your notes has its own icon.
- Large text: the notes list switches to one column and labels no longer get cut off.

### Fixed
- Deleting a recording no longer says "Recording interrupted".
- The timer stops when you tap Done, so the saved length matches what you saw.
- An expired session asks you to sign in again instead of showing "Invalid credentials".
- Unlocking encrypted notes is faster and always ends with a clear result.
- If the microphone is blocked, the app offers to open settings.
- The AI limit is shown right away instead of after a long wait.
- Russian and other languages use the correct plural forms; dates follow the app language.
- The keyboard no longer covers the sign-in fields.

## [1.0.110] - 2026-11-19

### Fixed
- Pressing Back while recording no longer deletes the recording: you can continue, save or delete it.
- Leaving a note whose original text is empty no longer moves it to the trash when an improved version has text.
- Saying "I haven't bought milk yet" no longer ticks "milk" in a checklist.
- If a note can't be saved, the editor stays open and offers to try again.
- Comparing versions shows when a task was ticked or unticked, and AI actions see which tasks are done.
- A version you renamed keeps its name after a voice command; Undo keeps working after switching versions.
- Recording length no longer includes paused time.

### Changed
- The recovery key screen no longer promises an automatic restore it can't confirm; the recovery words are shown after setup.
- Clearer empty search under a tag, an export summary before the ZIP, more readable subscription terms with the price on the button.
- After signing in from Ask you return to your question; the email check shows network errors with a retry.
- The playback position can be read and changed with TalkBack and VoiceOver.

## [1.0.109] - 2026-11-19

### Fixed
- A pen stroke no longer disappears for a moment when the pen lifts.
- Pencil strokes keep their graphite texture when the pen lifts, and show no darker bands while being drawn.
- Less of the predicted line ahead of the pen disappears when a fast stroke ends.

## [1.0.108] - 2026-11-18

1.0.107 was built but never published; its changes ship here.

### Fixed
- Long, fast pen strokes no longer blink or show thin gaps while they are being drawn.
- Wi-Fi and a portrait screen are no longer required to install the app.

### Added
- Pin a note to the Android home screen; the shortcut follows the note's title.

### Changed
- The audio player and note editor were reworked; note cards find a recording placed after a drawing or photo.
- The drawing editor keeps its save action visible on narrow screens and with large text.
- Settings and the paywall name the right app store, and plans load even when the account lookup fails.
- Billing library updated (RevenueCat 10); App Store subscriptions prepared for iOS.

## [1.0.106] - 2026-11-17

### Fixed
- Saved and synced audio retains its actual container, including older WAV recordings stored with an M4A filename.
- Imported WAV audio is normalized before offline speech recognition.
- Successful silent recordings and quiet meeting segments no longer remain queued for automatic transcription retries; later meeting speech continues processing.
- Voice-note titles preserve times and decimal numbers such as 3.15.
- Audio sync MIME types remain compatible with existing servers, and temporary audio cleanup covers supported containers.
- Transcription provider failures show a readable, translated recovery message.

### Changed
- Compact speech models explain their accuracy limitations and the storage/memory tradeoff of the more accurate model.

## [1.0.105] - 2026-10-27

### Fixed
- Drawing and eraser cursors redraw at the display frame rate instead of pen sampling frequency; erasing no longer rebuilds the React Skia tree for every edit.
- Erasing on dense drawings reuses unchanged groups of strokes instead of rebuilding the whole page's ink picture for each pass. Missed strokes no longer allocate copies of their samples.
- Native handwriting no longer retains obsolete rendering snapshots for the lifetime of the drawing canvas.

## [1.0.104] - 2026-10-25

### Added
- Voice notes get topic tags automatically: the AI suggests up to three, reusing your own tags, written as a line of #hashtags at the end of the note (delete any you don't want). A note started while the list is filtered by a tag gets that tag.
- The note's latest recording plays from a small button next to the date.

### Fixed
- Fast handwriting no longer blinks, and a stroke is no longer lost when the theme changes or the drawing closes under the pen.
- The eraser keeps up on a full page: the page is drawn once into an image and only the erased part is redrawn.
- Text typed just before leaving the app is saved even if the system closes it in the background.
- The app no longer sits on its splash screen for up to a minute on Wi-Fi without internet or a weak signal.
- Dictate works without downloading the on-device speech model (the recording is transcribed the usual way).
- A dropped connection while online is retried automatically and no longer reported as "No internet connection".
- A long recording that heard almost nothing can be kept instead of being discarded.
- Deleting from an open note offers Undo, as in the list; "Note moved to trash" reads naturally in every language.
- "Add text" in Voice recordings no longer adds words that are already in the note; a recording there starts playing on the first tap.
- Drawing: Back closes an open palette first, a tap that closes a popover draws no dot, a drawing opens with the last pen instead of the lasso or eraser, and the Shapes switch no longer looks like a selected tool.
- Ticked checklist items are struck through.
- The big "Notes" heading over the list is gone; the tag chips filter the list.

## [1.0.103] - 2026-10-24

### Fixed
- Android: handwriting no longer lags behind the pen or freezes the app. The line under the pen is drawn natively, in a low-latency layer, with pen motion prediction, however much is already on the page; the stroke looks the same before and after the pen lifts.

## [1.0.102] - 2026-10-23

### Fixed
- Edits after accepting an AI version (e.g. ticking a checklist) are saved and undoable again; Undo can no longer wipe a version or many edits at once.
- A voice command the AI could not carry out is not pasted into the note; it can be inserted or retried. Limit messages say whether cloud minutes or AI is used up.
- Clearing a new note no longer leaves an endless spinner; a note starting with a recording keeps its player when you type; the first letters after Enter in the title are kept.
- Undo after deleting notes always restores them; a version delete keeps its full Undo window.
- The drawing survives the Esc key and a light/dark switch; Lasso right after picking it selects instead of drawing.
- Highlighted text is readable in dark mode.
- Drawing with a pen no longer falls seconds behind: the stroke being drawn is redrawn at most once a frame instead of for every one of the hundreds of pen samples a second.
- Drawing toolbar buttons stay in place when switching tools, so a tap always lands on the tool you aim at.
- A small letter ("o", "l") no longer turns into a shape when the pen rests for a moment; shapes need a longer hold.
- In dark mode the toolbar shows colours as the ink appears on the page.
- The drawing in the note is as smooth as on the canvas (curves instead of straight segments).
- After editing a tall drawing the note shows its top instead of the blank bottom.
- The eraser takes a typed label only when it passes over it, not when its edge brushes the label.
- Search results start at the top of the list.
- Pinning a note or switching between its Original and AI versions no longer moves it to the top or shows a new "edited" date; only changes to its text, title, drawing, checklist or audio do (also on your other devices once the server is updated).
- Tablet landscape: the Aa formatting panel folds into one row above the keyboard, so several lines of the note stay visible.
- Formatting buttons are greyed out while typing in the title (titles are plain text).
- Guest voice notes get a title from the first sentence of what was dictated, made on the device.
- The sign-in hint after a voice request says what the AI would do (checklist, title or other change) instead of always "checklist".
- Portuguese and Chinese use one name for Checklist in the AI preset, versions and the toolbar.
- Ask your notes shows citations as small numbers matching the source chips; stray "[1]" markers are gone.
- An untitled checklist card lists its items with their boxes instead of a bold first line with a "☐".
- A new checklist keeps one font size while you type its first items.
- The editor header no longer slides in under the status bar when a note opens.
- Very long strokes no longer slow the pen down: only the newest part of the stroke being drawn is rebuilt each frame.
- Strokes drawn while the app switches between light and dark mode are kept.
- A palm that touched before the pen, or a stroke cancelled by a second finger, leaves no ink behind; picking a tool never stalls the app while a stroke is being drawn.

### Added
- First run: a sign-in screen that says what an account gives (free minutes, AI, sync; your notes come with you), Google first; honest welcome copy; Ask notes explains up front how to get AI; "Set up AI on this device" preselects the right model.
- A clearer subscription screen: what Pro adds, renewal and cancellation note, Terms and Privacy.
- Notes list: Pinned and Others sections, checklists with done items struck through, a hint when free minutes run low.
- A Checklist preset for AI improvements; versions made from your own instruction are named after it.
- Try Pro free for 7 days, once per account and without a card: offered on the subscription screen, when free minutes or AI run out, and in the low-minutes hint. Settings and the subscription screen show "Pro trial · N days left"; it ends by itself, and buying a plan replaces it.
- Notes with a drawing show a small picture of it in the notes list (inverted on the theme paper in dark mode).
- Free guest minutes are protected with Google Play Integrity: a new guest session is confirmed with Google Play, so reinstalling the app no longer resets the free minutes. Where the app cannot be confirmed, the app asks you to sign in to keep transcribing; without Play services the app still starts and works.

- The drawing tools, colours, sizes and paper you last used are remembered, also after the app restarts, and a new drawing starts with them.
- A calmer formatting toolbar above the keyboard with an Aa panel (text styles, B/I/U/S, highlight, lists, numbered list, indent, quote) and a hide-keyboard button; picking a highlight colour no longer closes the keyboard.
- A note with text and a recording shows the recording's length on its card.

### Changed
- Straightened shapes are clean geometry: an even line with neat round corners, no pen wobble; a hand-drawn rectangle comes out level even when a side wobbles.
- The highlighter darkens what is under it, as on paper: ink under it stays readable.
- The lasso actions sit at the bottom, away from the selection; the page counter appears once a second page has ink.

## [1.0.101] - 2026-10-23

### Added
- Eraser that rubs out only the ink under it, cutting strokes where it passes (or, as before, whole strokes); three eraser sizes. A pen's eraser end or side button erases with any tool (Android).
- Shapes: draw a line, circle, ellipse, rectangle, triangle or other polygon and hold the pen still for a moment, and it is straightened (lines level out near horizontal, vertical and 45°); a toolbar switch turns this off.
- Lasso: circle strokes and labels to select them, then drag to move, duplicate, delete or recolour them with one tap (each step can be undone).
- Thickness and quick colours right in the drawing toolbar; the toolbar sits above the canvas (in the header on wide screens) and can be hidden.

### Fixed
- Fast handwriting no longer makes the previous strokes vanish for a moment.
- A palm resting on the screen while writing with a pen no longer cuts the stroke or zooms (Android).
- The end of a finger stroke is no longer cut short.
- A fast eraser stroke erases everything along its path, not only where the touch samples landed.

- The launch screen in dark mode shows a light logo on the dark background instead of a white square around it.

### Changed
- The dot shown under a hovering pen is fainter.

## [1.0.100] - 2026-10-23

### Changed
- A calmer, clearer design across the app: one accent colour, grouped rows, pill buttons, sentence-case labels and sheets with the title on the left. Dialogs on Android are drawn in the app's style instead of the system's teal capitals.
- First launch: no search bar until there is a note; the "Tap the microphone" hint sits right above the button and starts recording when tapped.
- A new note opens with the keyboard up; an untitled note shows a plain "Title" hint instead of a grey copy of its first line.
- The recorder takes the place of the bottom bar, finishes with a check mark, says what will happen to the recording, and asks for a second tap before deleting one longer than 5 seconds.
- Note versions: one segmented switch with fading edges; renaming and deleting moved to All versions, so a stray tap no longer removes a version. Undo stays for 8 seconds.
- The AI sign-in prompt offers "Set up AI on this device"; Ask your notes opens with what it does, privacy as a footnote.
- Paywall prices say their period; speech languages are listed in their own names; Visual/Markdown editing moved into Text appearance.
- Cards for handwritten notes say "Drawing" instead of showing an empty card.

### Fixed
- Android Back leaves selection, a tag filter or a search instead of closing the app.

## [1.0.99] - 2026-10-23

### Added
- Drawing layouts: notebook pages (one under another; a new blank page always follows the last one written on, with a page counter) or an endless canvas that moves in every direction and zooms out to an overview. Chosen in the paper menu; drawings made before keep their endless sheet.

### Changed
- Handwriting feels natural: what is already written no longer changes shape while the stroke continues or when the pen lifts, the line stays under the nib, and letters keep their curves (lighter smoothing, no predicted tip).
- On Android every pen sample is delivered to the canvas instead of one per screen frame, so fast writing is smooth instead of angular.
- Scrolling and panning glide on after a swipe; large drawings render faster.

## [1.0.98] - 2026-10-22

### Added
- Drawing in notes: the pen button opens a full-screen canvas; the drawing is inserted into the note and opens again on tap. Five pens (fountain pen with a slanted nib, ballpoint, grainy pencil, pressure brush, highlighter) with five widths each, an eraser, undo/redo (also two- and three-finger taps) and pinch zoom. Pressure and tilt from a stylus are used; with a stylus, fingers scroll instead of drawing (can be switched off).
- Colors: a 24-color palette, a custom color picker and recent colors; every pen keeps its own color and width.
- Text labels on drawings: tap to type in place, tap a label to edit, drag to move; the page scrolls a label above the keyboard.
- Paper: blank, dots, grid, fine grid, lined, wide lines or notebook, in seven sheet colors; saved with the drawing and shown in the note.
- Drawings are part of the note: they sync and are end-to-end encrypted like the text. The ink follows the pen with a short predicted tip.
- A drawing in progress is saved into the note when the app goes to the background, so it survives Android closing the app. Labels in Japanese, Chinese, Hindi, Arabic and emoji render with the system fonts.

### Fixed
- Android tablets on Android 15 and older no longer start in a narrow phone-shaped window: the orientation is decided from the screen size, not locked in the manifest.
- Sync: a change from another device that failed to save locally ("database is locked") was skipped for good; it is now downloaded again on the next sync. A sync requested at launch while the encryption key was still loading is no longer dropped.
- Notes with drawings are not switched to Markdown editing, which would have removed the drawing.

## [1.0.97] - 2026-10-21

### Changed
- Turning off "Work without internet" no longer asks to remove the models: they stop being used (recordings go to the cloud) and stay on the device, so turning it back on is instant. Space can still be freed from Settings → Models while it is off.
- When on-device transcription is chosen and keeps being slow on the device (two of the last three recordings took longer than the recording itself and at least 15 s), a short bar suggests the cloud with a one-tap switch. It shows at most once every two weeks, never for protected notes or without internet.

### Fixed
- The app opens faster: notes already on the device appear as soon as they are readable, and the first sync continues in the background. Launch no longer downloads every note to check for encryption, has no fixed minimum splash, and no longer shows an empty list or a blank screen before the notes.
- Voice notes no longer get a made-up title: without a model title the note stays untitled instead of being called "AI Agent" or taking the first words cut mid-sentence.
- On networks that block Google's connectivity check, recordings are no longer kept offline: our own server is asked first, and pending recordings retry.

## [1.0.96] - 2026-10-21

### Fixed
- Tablets and iPad: the app language picker, rename-version and recovery-key dialogs, the transcription language list, version comparison, the encryption banner, the selection bar, the undo snackbar, toasts and the QR-scanner button no longer stretch across a wide screen; the welcome cards keep the search bar's width.
- Android tablets and unfolded foldables (600dp+) rotate on Android 12–15 too; phones stay portrait. Window resizes, and folding on most foldables, re-lay out the screen instead of restarting it; a narrow split-screen or desktop window is not locked to portrait.
- The editor's "More" menu scrolls when it is taller than the window (tablets in landscape, large fonts), so Protect and Delete stay reachable.
- The AI result preview resizes with the window instead of keeping its size from app start. On iPad the editor toolbar sits on the keyboard in Stage Manager windows and with a hardware keyboard (it used to rise by a whole hidden keyboard).
- Editor messages shown while typing appear above the keyboard and the mic button instead of behind the keyboard.
- Texts no longer call the device a phone, which read wrong on tablets and iPad: all 10 languages say "this device", and the "Only on this device" switch has one name everywhere it is mentioned.
- "Only on this device" stays in force when a downloaded model is missing; after a network failure recordings fall back to a downloaded model; the local/cloud status is clearer; model and removal dialogs work on small screens with large text.
- Voice notes: the note can be renamed from any version, dictation no longer adds the raw text next to the formatted one, delete confirmations list what will be removed, and questions to notes keep checked task states.

## [1.0.93] - 2026-10-19

### Fixed
- New text drafts save while you type; audio is encrypted and saved before transcription starts. Interrupted transcription resumes when the note is reopened.
- Recording captions are encrypted locally, including existing captions when read. Retry keeps the original version and dictation mode, and protected audio stays on the device.
- Incomplete meeting transcription remains queued. Retry parts are encrypted and temporary decrypted parts are removed.
- Imported audio opens a separate note. Markdown export preserves checkboxes and formatting.
- Compact version tabs distinguish repeated actions and preserve user-given names.
- Undated notes cannot acquire model-invented reminder dates/times without recognizable evidence in the source. Unsupported date expressions conservatively remain undated.

### Changed
- Conservative offline downloads for low-memory or unknown devices: speech first, optional AI separately. Local processing shows elapsed time and an option to choose cloud processing for future recordings.
- Clearer cloud/local explanations and review hints for generated text and tasks. AI results still need review; the small local model can make factual errors.

QA: `docs/qa-notes-voice-2026-10-19.md` and `docs/release-1.0.93-2026-10-19.md`.

## [1.0.92] - 2026-10-18

### Fixed
- Keeping notes on sign-out also keeps their encryption key, so they remain readable after restarting the app.
- Signing out and removing local data resets the sync cursor for a complete restore on the next sign-in, and preserves other accounts' local notes.
- Parallel first saves share one device key; key storage failures no longer silently generate or use an unsaved key.
- Sign-out warns about unsent changes even when sync is disabled or notes are locked.
- Recovery accepts QR screenshots in PNG as well as JPEG, shows unlock progress, validates incorrect keys inline, and explains locked notes on a fresh device.

Verified with the automated suite and two Android API 36 emulators using isolated test accounts and the real local auth/sync services: keep/delete sign-out, cold starts, uninstall/reinstall with recovery key, cross-device editing and account isolation. Google cloud key restoration and production Google sign-in were not verified in this run. See `docs/encryption-recovery-qa-2026-10-18.md`.

## [1.0.91] - 2026-10-06

### Added
- Voice requests without a switch: every recording is either dictation (inserted as is) or a request ("make a shopping list…", "name the note…"). Online with an account our server decides; with "Only on this phone", offline or in a protected note the phone model does (Qwen3.5 2B/4B, short phrases only, so long dictation is never delayed). The original note is never rewritten: results go to a separate version.
- Settings → Voice & AI → Models: pick any speech and AI model. The best fit for the phone is marked; a heavier one gets a calm note (and, with "Only on this phone", an offer of Vaulto cloud); models too big for the phone's memory are shown but disabled.
- Offline models download in the background on Android (system download manager): the download keeps going with the app closed, resumes after network drops, shows progress in notifications, and the app picks it up again when reopened.

### Changed
- The "Agent" chip in the recorder is gone.

## [1.0.90] - 2026-10-05

### Changed
- First sign-in: when the encryption key reached the Google backup (iCloud Keychain on iOS), there is nothing to write down — a short banner says the notes are end-to-end encrypted and where the key is. Without a cloud backup the 24-word key is shown as before, until saved. The key is always in Settings → Recovery key.

## [1.0.89] - 2026-10-05

### Added
- The encryption key is kept by the phone: Google Block Store on Android (survives a reinstall and moves to a new phone with Google backup; the cloud copy is end-to-end encrypted with the screen lock), iCloud Keychain on iOS. Signing in again opens the notes without typing the key.
- Settings shows where the key is kept ("In your Google backup" or, in warning colour, "Only on this phone"); viewing the key asks for the fingerprint or PIN.

### Fixed
- After signing in again the kept key was found but the notes stayed locked (a restore attempt interrupted by the sign-in reload was counted as done).
- Sign-out dialog explains how encrypted notes are opened again.

Verified on two emulators against production: new account, sign out/in, switching accounts on one phone, one account on two phones (QR), sign out with delete, legacy passphrase account.

## [1.0.88] - 2026-10-04

### Added
- Voice works right after install: guests get 10 free minutes of cloud speech-to-text; when they run out, sign in for more or use the phone model.
- Offline mode, one switch: the best speech and AI models this phone can run are downloaded together; "Only on this phone" keeps voice and AI on the device.
- End-to-end encryption on by default: on sign-in, sync is encrypted with a generated recovery key (24 words + QR), shown once until saved; a new phone unlocks with the key or its QR.
- Offline recordings turn into text automatically when the network is back.

### Changed
- Settings: "Voice & AI" replaces the AI Model card, its switches and model lists; Cloud Sync shows its protection and the recovery key; export/import are list rows; calmer account footer.
- A transcribed recording shows only its text in the note (the audio stays in the note's recordings).

### Fixed
- Importing the recovery key's QR from an image (never worked); the unlock sheet no longer closes when the gallery opens.
- Signing out with notes kept and into another account no longer moves the first account's notes into it.
- Out of cloud minutes with the phone model downloaded: transcribed on the phone.
- Model downloads: no duplicate or corrupted downloads, the model in use stays until the new one is ready, early cancel works.

Verified on two emulators syncing one encrypted account (create, edit, delete both ways; unlock by QR; server stores only ciphertext).

## [1.0.87] - 2026-10-02

### Fixed
- On-device transcripts no longer contain Whisper sound captions such as "[Birds chirping]" (brackets inside speech are kept).
- Unencrypted recorder leftovers (interrupted recordings, meeting joins, shared audio) older than a day are deleted from the cache on start.

Verified on a release (R8) build: widget record/write/ask and Share to Vaulto from a cold start; meeting chip lock, pause across a part switch, joining parts and cancel without leftovers.

## [1.0.86] - 2026-10-02

### Fixed
- Meeting mode: cancel or pause during a part switch stopped the microphone correctly; a failure to continue, a last part that fails to stop, a failed join or an interruption now keeps the parts already recorded instead of losing the meeting; the Meeting chip locks once parts exist.
- After using the widget's record button, a theme change could open the recorder again.
- Trash: restoring brings back AI versions (e.g. meeting notes) and every recording; a double tap no longer creates two copies; "sign out and erase" also erases the trash and its recordings; a guest's trash moves to the account on sign-in; empty drafts no longer land in the trash.
- Share to Vaulto: large audio files are copied in the background (no freeze); reopening the app from Recents no longer imports the same share twice.
- Reminders from protected notes show a generic title on the lock screen.

## [1.0.85] - 2026-10-02

### Added
- **Share to Vaulto** (Android): text and links shared from any app become a new note (the subject, if any, is the title); audio files are transcribed and kept as a playable card.
- **Quick Settings tile** "Vaulto: record" and a **home-screen widget** (record / write / ask), light and dark, localized.
- **Trash**: deleted notes stay 30 days and can be restored with their recordings (Settings → Notes → Trash); delete for good or empty the trash. The undo bar now says "Moved to trash".
- **Tags**: #hashtags in the text become tags, with a filter row above the list; tags are highlighted in cards. They live in the note text, so they are encrypted and synced with it.
- **Meeting mode**: a "Meeting" chip in the recorder records up to 60 minutes in parts, transcribes each part, then writes a "Meeting · <date>" version with summary, key points, decisions, an action checklist and open questions. A "Meeting Notes" preset is in the AI menu for any note.
- **Task reminders**: a bell next to each dated task in "Find tasks" sets a notification at its time (9:00 when only a date is known); tapping it opens the note. Works offline.
- **Weekly summary** (Settings → Notes): a Sunday 18:00 notification opens the notes chat with a summary of the last 7 days.
- **Export / import**: export every note as Markdown files in a ZIP (protected notes are never exported in plain text); import .md/.txt files, a ZIP, or a Google Keep Takeout (checklists kept, labels become tags).

### Fixed
- Untitled notes always show their text in the card (single-line notes could show an empty card or a bold made-up title).
- Editor toasts are translated; error toasts show an error icon.
- An offline session could switch Agent Mode off for good.

## [1.0.84] - 2026-10-02

### Changed
- **Works offline with downloaded models**: without internet, recordings are transcribed by the on-device Whisper model and text editing, the notes chat and "Find tasks" run on the on-device AI, even when the cloud is the chosen provider. The cloud agent is skipped offline and the transcript is inserted as is. Protected notes still follow only the explicit choice.
- **Voice in the note**: the recording card is added under its transcript, not only when there is no text.
- **Note cards**: voice-only notes show a mic, a wave and the length instead of a "Voice note" placeholder; untitled notes show their text instead of a cut title repeated by the preview.
- The 4B on-device model is recommended from 8 GB of RAM (2B below).

### Fixed
- Recording offline with cloud transcription made the voice note appear only after a request timed out (up to 90 s); it now appears at once with "No internet: the recording is saved".
- New voice notes showed 0:00 as their length; lengths lost when a note was saved as markdown are restored from the stored recordings.
- The audio card's first tap switched the note to edit mode instead of playing.
- The app could be killed for memory on 6 GB phones when speech and AI models were both loaded; they are now never in memory together, and the speech model is freed after a quiet minute.
- The on-device grammar check almost always answered "No errors"; it now returns corrections for review.

## [1.0.83] - 2026-10-02

### Added
- **Tablet layouts**: the notes grid has 3 columns on tablets and 4 in wide landscape; the editor, settings, notes chat, paywall and sign-in screens keep a readable centred column; bottom sheets and the recorder bar stay phone-width.

### Fixed
- Layout survives rotation: sizes are read live instead of once at start (Android 16 ignores the portrait lock on large screens, so tablets rotate).

## [1.0.82] - 2026-10-02

### Added
- Google button on the sign-up screen (new Google users accept the terms on the legal screen); the official multicolour Google logo.

### Changed
- Settings: sync and encryption rows use the same weight as the AI rows; the encryption row reads "End-to-end encryption"; Agent Mode explains why it is off (on-device AI, or not signed in); guests no longer see the sync card (the account card offers sign-in).
- Sign-up subtitle says what you get ("30 minutes of transcription free"); consent reads "I accept…" with Russian links in the right case (also on the legal acceptance screen).

### Fixed
- Primary buttons had dark text on blue in the dark theme ("Sign in or create account").
- Compare versions: a removed word and its replacement no longer run together.
- The version close button is a 48dp target; the prompt builder hint sits under the field it explains.

## [1.0.81] - 2026-10-02

### Added
- **Dark theme**: System / Light / Dark in Settings, applied instantly without a restart (the open screen stays put). Editor, audio card, status bar and navigation follow; iOS now follows the system appearance.
- **Undo for deletes**: deleting from the list needs no confirmation; notes leave at once and an "Undo" bar stays for 5 seconds before anything is erased.
- **Haptics** on record start/stop, selecting notes, delete, copy, sending a question, adding tasks, plan and theme choice.
- **Animations**: cards sink slightly under the finger; the list animates when notes are added, removed or filtered.
- **Arabic right-to-left**: the whole layout mirrors (one quick reload on switching); directional icons flip; note text aligns by its own script in cards and in the editor.
- **Offline note** on the list: "Offline. Changes are saved and will sync later."

### Changed
- **Paywall**: selectable plans with the yearly one preselected, monthly equivalent price, one "Continue" button; the hidden Custom AI is no longer listed as a benefit.
- **Recorder toggles**: "To text" / "Agent" with a check mark and filled state instead of "Transcribe ON / AI Agent OFF".
- **Errors**: no internet, timeouts and 502/503 read as plain sentences in the app language (was "java.net.UnknownHostException…"); the notes chat suggests on-device AI when offline.

### Fixed
- Large system fonts (checked at 1.3× and 1.8×): recorder toggles no longer run off screen, theme options wrap, chat empty state stays centred.
- Recordings sheet: translated actions ("Add", "AI", "View" were English), dates in the app language, larger targets, actions wrap under the duration.
- Audio card showed a ">" character instead of a play icon before the first tap.
- Remaining English alerts (sharing, model download/delete, prompts, AI sign-in) are translated.
- Unlock banner wording; selection checkmark no longer covers the card title.

## [1.0.80] - 2026-10-02

### Fixed
- **Data loss after "Keep on this phone" sign-out**: account notes that cannot be decrypted without the account were shown to the guest as empty "Voice note" cards (when they had audio); deleting one synced and deleted the real note on the next sign-in. Undecryptable notes are now marked `locked`, hidden from the list, search and notes chat, and never pushed. A banner ("Account notes kept on this phone: N") explains them and offers Sign in.
- Guest Settings showed the previous account's encryption controls in the cloud-sync card.
- Selection mode header buttons are 48dp.
- Unlock banner says "secret phrase" like the unlock dialog (ru, fr said "password").
- Untitled notes: the auto title is the whole first sentence when it is short (up to 6 words), otherwise its first words with "…" — no more "Ship v2 is". Card titles get two lines.
- "Find tasks" also picks up planned work with a deadline or an owner ("v2 ships on Thursday").
- Versions: the Original chip uses a document icon (the lock read as "encrypted"); the version name is not repeated as its title; row actions are one equal-width 48dp column.
- Russian notes-chat example is gender-neutral.
- Settings: a long email stays on one line (ellipsis in the middle); the account email is no longer written to the log on every render.

### Changed
- **First-launch empty list**: a short welcome (voice to text, AI tidy-up, private by default) instead of a single line.

## [1.0.79] - 2026-10-02

### Changed
- **Custom AI hidden** (CUSTOM_AI_ENABLED=false): on-device AI covers the private/offline case, so AI is "Vaulto AI" or "On this phone" in one row. A stored Custom AI (or legacy self-hosted) choice falls back to Vaulto AI; the code stays for a one-line return.
- **Search bar**: an account avatar (initial, or a person icon for guests) replaces the gear, as in Keep/Gmail — the gear read as "search settings".
- **Editor mic button**: a small sparkle badge shows the agent is on, instead of curved 8 px "HOLD: NO AGENT" text (the long-press hint is kept for screen readers).
- **Home dock**: the tiny "Hold to switch" caption under the mic is gone.

### Fixed
- Note dates follow the app language (were in the device language: "Sep 30" on a Russian UI).
- Model sizes use the locale's decimal mark ("2,7 ГБ").
- AI preset descriptions readable (were near-invisible grey) and allowed two lines; the sheet's Cancel is 48dp.
- The "AI is working" pill had a grey box behind it on Android (shadow through a translucent fill).
- Settings: legal links wrap instead of running into the screen edges.
- Russian: chat title "Вопросы по заметкам".

## [1.0.78] - 2026-10-02

### Changed
- **On-device models screen redesigned**: one card per kind ("Speech to text" — Whisper, "AI on this phone" — Qwen3.5) with a clear status (Ready · works offline / Downloading · N% / Not downloaded); each model is a full-width row with its size, what it is good for, a "Recommended" tag picked for this phone, an "On phone" mark, and a 48dp download or delete button. Downloads show a progress bar with "X of Y · N%" and Cancel. Text is 13–16 px instead of 8–10 px, and every label is translated. Models that do not fit the phone say why. Whisper Large is hidden (Turbo is as accurate at a fifth of the size).
- **Speech model dialog** uses the same language: radio rows with size and description, "On phone" for downloaded models, "Use this model" instead of re-downloading, and it starts on the best model that fits the phone.

### Fixed
- **Agent Mode turned itself off**: choosing Custom AI or on-device AI stored "agent off", so it stayed off after switching back to Vaulto AI. Unavailability is now shown, not stored; the stored value is reset once to the default (on).
- A cancelled or failed model download no longer leaves the unfinished model selected; the previous working model is restored.

## [1.0.77] - 2026-10-01

### Fixed
- **Google sign-in failed** ("unauthorized_client"): the app requested the server auth code for one OAuth client of the Google Cloud project while the auth server exchanges codes as another. The app now uses the client the server exchanges with. The server also stopped logging the client secret and one-time codes.

## [1.0.76] - 2026-10-01

### Changed
- **R8 code shrinking and obfuscation** in release builds, plus resource shrinking (Google Play flagged 2% obfuscation). The arm64 APK went from 230 MB to 115 MB. A minified release build was checked on the emulator: sign-in, E2EE unlock, sync, cloud AI, Whisper download and live dictation, voice recording and the editor.
- **On-device model memory**: the LLM weights are released after 90 s without a request, not only when the app goes to the background.

### Fixed
- **Live dictation could not be undone**: the text before dictating is now recorded, so Undo takes the dictated words back out.
- **Whisper "hearing" subtitles in silence**: typical hallucinations ("Продолжение следует…", "Субтитры сделал …", "Thanks for watching", "[Music]") are dropped from on-device transcripts and dictation.
- **Inline audio player**: drawn play/pause icons instead of ">" and "||" text.

## [1.0.75] - 2026-10-01

### Added
- **Fully offline AI ("Local" provider)**: Whisper for voice plus an on-device language model for AI edits, the notes chat and Find tasks — nothing leaves the phone and everything works without internet. Models are Qwen3.5 (0.8B ~530 MB, 2B ~1.3 GB, 4B ~2.7 GB, replacing Phi-2/TinyLlama/Gemma 2/Mistral 7B); the default follows the phone's memory (4B from ~6 GB). Context grows to 4096 tokens, rewrites get an output budget sized to the note, tasks use schema-constrained JSON, and the model is told to keep the note's language and never add details. Tested offline on a 6 GB emulator: 2B answers in ~4–6 s, 4B in ~15 s with cloud-like quality.
- **Private AI for protected notes**: with on-device AI, protected notes can use AI features and the notes chat, since their text stays on the phone.
- Downloading a model asks first, shows its size and warns on mobile data; AI features explain when the model is not downloaded yet.

### Fixed
- **Signed out after a lost token refresh**: refresh tokens rotate on use; when a phone lost the rotation response it kept the old token and was signed out at the next refresh (seen in production). The server now recovers when the token issued in its place was never used, and the app routes every refresh through one shared, de-duplicated path that keeps a session someone else just refreshed.
- **Notes chat**: free source slots are filled with recent notes, so answers can use notes that share no word with the question (a grocery list for "what should I buy?").
- **Touch targets**: sign-in screen, passphrase dialog, AI provider and model buttons, unlock banner — at least 44–48dp.

## [1.0.74] - 2026-09-30

### Fixed
- **Voice transcription**: Uploads failed with "Unsupported FormDataPart implementation" because SDK 57's `expo/fetch` cannot send React Native `{ uri }` file parts; audio is now sent as an `expo-file-system` `File` (Vaulto AI and custom OpenAI-compatible endpoints).
- **Recording inside a note**: A plain tap on the in-note mic opened a recorder that never started; it now records immediately (tap and long-press only choose the mode).
- **AI agent**: A voice note turned into a checklist no longer keeps the raw dictation above the list; titles in a different script than the note (e.g. a Russian title on an English note) are dropped in favour of one derived from the content.
- **AI improvements**: Variant titles come from the first line/heading instead of gluing heading and list items together; blank lines from model Markdown no longer become empty paragraphs.
- **Raw mode**: "Raw Markdown" shows and edits Markdown instead of editor HTML; "Copy Markdown" copies real Markdown; Markdown links round-trip.
- **Checklists**: Ticking a checkbox while reading no longer switches the note into edit mode.
- **E2EE startup**: The notes list re-reads local data once the master key is restored, so notes no longer disappear after a reload; expected "E2EE locked" is not logged as an error.
- **Microphone permission**: The recorder panel waits for the permission answer and explains a denial.
- **Custom AI**: Opening the Custom AI tab no longer switches the provider until a connection test succeeds.
- **Paywall**: Shows a message and a retry button when plans cannot be loaded.
- **Android release build**: `hermesCommand` pointed at `react-native/sdks/hermesc`, which React Native 0.86 no longer ships; release builds now use the `hermes-compiler` package.

### Added
- **Note versions**: Chips name the step that produced a version ("Summarize", "Make Professional → Summarize") instead of repeating the first words of the text; duplicates are numbered.
- **Improve from Original or this version**: With a version open, the AI sheet asks which text to improve; the result is always saved as a new version, so an existing version is never overwritten.
- **All versions sheet**: A list of every version with its step, title, time and preview, plus "Use as main text" (the old original is kept as "Previous original"), "Copy to new note" and delete.
- **Compare with Original**: Word-level diff of the open version against the original.
- **Swipe between versions** while reading a note.
- **Ask your notes**: A chat that answers questions from your notes with numbered sources that open the note. Retrieval runs on the device over decrypted notes; only the best-matching excerpts go to the AI, and local-only notes stay out unless AI is allowed for them. Opened from the new ✨ dock button or "Ask AI" under a search.
- **Find tasks**: The note menu extracts action items with dates resolved against today ("on Friday" → Fri, Oct 2), adds the chosen ones as a checklist (skipping ones already there) or opens each in the system calendar editor to set a reminder (`expo-calendar`, no calendar permission needed).
- **Transcribe on device**: A Settings switch downloads a Whisper model once and then transcribes recordings (plain and Agent Mode) on the phone, offline, without the audio leaving it; real-time dictation in the editor toolbar is enabled. The all-local AI provider stays off.
- **Protected notes** (replace "local-only"): a protected note never leaves the device unencrypted. AI features, Find tasks, the notes chat, Agent Mode and cloud voice transcription are off for it; voice is transcribed on the phone (the app offers to download the speech model). It syncs only end-to-end encrypted — on by default, waiting for E2EE on accounts without it — and sync can be turned off with a warning that the note then exists only on this phone. The flag syncs across devices, and the server rejects any protected-note text that is not end-to-end ciphertext. Share/export stay off; existing local-only notes become protected with sync off. Without an account nothing syncs.
- **Free on-device transcription, offered where it helps**: a guest recording (cloud transcription needs an account) offers to download the speech model instead of only asking to sign in; the usage-limit dialog for transcription minutes offers "Transcribe free on this phone"; everyone else is asked once, after their third cloud-transcribed recording. The model dialog now explains transcription and dictation.
- **Home screen layout**: The bottom bar keeps three actions (✨ Ask, record, new note) with room between them; search is a bar at the top with Settings beside it, always visible (it used to appear only by scrolling a list of six or more notes). A search without results says so instead of "Tap the microphone to record".
- **Faster, smarter search**: The list searches the already-decrypted notes in memory instead of decrypting every note from the database on each keystroke; it matches plain text rather than HTML markup (no hits on tags, `&` works), every word in any order, inflected forms and ё/е, including versions. A background sync no longer resets an active search.
- **Touch targets**: Editor header buttons, sheet close buttons, version chips and actions, recorder controls, search bar buttons and the chat are at least 48dp (chips 40dp plus slop).

### Changed
- **Versions row**: "Original" stays pinned at the left; deleting a version is instant with Undo instead of a confirmation dialog.
- **One title per note**: Switching versions no longer changes the note title in the header or in the list.
- **Privacy**: A version's synced `label` now holds only the step name, never a title derived from the (end-to-end encrypted) note text or a custom prompt's name. Existing labels are rewritten once on the device at startup (and on the server by migration `20260930_01_sanitize_labels`), and the server rejects anything else.
- **Localization**: Remaining hardcoded strings (balances, AI presets, agent status, recorder chips, editor placeholder) are translated in all ten locales.
- **Accessibility**: Icon-only buttons have screen-reader labels.
- **Note cards**: Previews keep line breaks and checklist state; untitled notes use their first line as the title.

## [1.0.72] - 2026-09-11

### Added
- **Offline real-time dictation**: Local Whisper gains the turbo model, a streaming dictation wrapper, a download modal with progress, and a dictate button in the editor toolbar — speech-to-text works fully on-device.
- **Editor toolbar**: H1/H3 headings exposed; text styles moved ahead of headings so they stay reachable on narrow screens.

### Fixed
- **Lossless markdown round-trips**: Emphasis follows CommonMark flanking rules, so `user_id`, `my_file.txt` and `2 * 3 * 4` are no longer mangled into italics; empty runs (`**`, `~~`, `==`) are literal text; `- []` no longer throws on open; nested lists keep their indentation in both directions; `&amp;lt;` is not double-decoded.
- **AI improvements rendering**: AI-authored titles and variant chips no longer show raw markdown; the suggestion preview renders headings, lists, checkboxes, quotes, code and links; previously stored titles are conservatively healed.
- **Editor reliability**: The editor no longer binds to stale onChange/onFocus callbacks; active-formatting state reaches the screen only when it changes.
- **Editor typography**: Headings, blockquotes, code, links, rules and images are styled from the chosen base font size instead of the WebView defaults; toolbar and floating mic clear the Android navigation bar.
- **E2EE recovery**: Mobile recovery flow is crash-safe.
- **Localization**: All ten locales cover every key (aux.* namespace, reset-recovery keys, 29 previously missing keys); remaining hardcoded strings wired to i18n; note dates follow the app language; version row reads app.json.

## [1.0.71] - 2026-07-22

### Fixed
- **Safe account-wide encryption transitions**: E2EE enable, disable, recovery and destructive reset now use server-authoritative transition and vault generations so stale devices cannot overwrite or resurrect data.
- **Second-device recovery**: Locked devices keep new notes local, clearly request the passphrase, and isolate notes retained after a remote reset until the user chooses local-only, standard sync or E2EE recovery.
- **Encrypted audio migration**: Audio downloads and uploads are fenced together with note data during encryption transitions.

## [1.0.70] - 2026-07-21

### Fixed
- **Multi-device encryption sync**: Account encryption transitions are reconciled before applying sync responses, concurrent setup is handled safely, offline edits survive version conflicts, and voice recordings migrate with the active encryption generation.

## [1.0.69] - 2026-07-21

### Fixed
- **Localization Coverage**: Completed translations for Spanish, French, German, Portuguese, Chinese, Japanese, Arabic and Hindi — each was missing 137 strings (mainly the entire sign-in/sign-up/password-reset flow, plus assorted error dialogs and voice-recording notices) and silently falling back to English for that content.

## [1.0.68] - 2026-07-20

### Fixed
- **Forgot-Passphrase Encryption Reset**: The "Forgot passphrase? Reset encryption" flow no longer requires unlocking the device first. It now purges the account server-side (notes, key bundle, synced audio), flips the account to plaintext mode, and wipes the local device — all without needing the lost passphrase.

## [1.0.66] - 2026-07-04

### Added
- **Voice Note Sync**: Transcriptions and audio recordings now sync across devices. Audio uploads to S3-compatible storage via presigned URLs; on end-to-end encrypted accounts both the transcription and the audio blob are encrypted client-side with the master key before leaving the device.
- **Audio Sync State**: New local sync state (`audio_synced` / `audio_remote` / `audio_sha256`) drives idempotent retries and automatic re-upload after encryption mode or key changes; legacy local-only recordings are uploaded instead of being overwritten.

### Fixed
- **Editor Caret Visibility**: The caret now stays visible above the keyboard and the docked toolbar while typing (injected caret-visibility runtime + correct keyboard insets in visual mode on both platforms).

## [1.0.65] - 2026-06-28

### Changed
- **Version Bump**: Updated app versions and build numbers across all release targets.

## [1.1.0] - 2026-05-13

### Changed
- **Unified Release Update**: Synchronized versions across the entire Vaulto ecosystem (Cards, Notes, Auth, and Sync services).
- **Google Sign-In Configuration**: Fixed misconfigured Google Client IDs and synchronized `google-services.json` across products.

## [1.0.63] - 2026-05-08

### Added
- **Full Localization**: Completed the internationalization for all core screens including Authentication, Security, and Subscriptions in English and Russian.

## [1.0.62] - 2026-04-08

### Fixed
- **Android Autolinking Cache Recovery**: Clear stale generated Android build/autolinking artifacts after moving the project directory.
- **Profile & Usage Refresh**: Load authenticated profile data and current-period usage from the gateway usage endpoints.
- **Note Editor Navigation Safety**: Prevent route param updates from firing against an already-unmounted note editor screen.

## [1.0.57] - 2026-04-08

### Added
- **Note Protection**: Added protection for the original note variant in Agent Mode to prevent overwrites from voice commands.

### Changed
- **Version Bump**: Updated app versions and build numbers across all release targets.

## [1.0.51] - 2026-04-01

### Changed
- **Annual Plan Savings**: Added savings percentage calculation and display for the yearly paywall plan.

### Fixed
- **Visual Editor Checklist Persistence**: Fixed checklist notes not persisting reliably after edits in the visual editor.

## [1.0.50] - 2026-03-27

### Added
- **Inline Voice Players**: Voice recordings can now be inserted directly into note content as embedded audio blocks in both visual and raw editing flows.

### Fixed
- **Done Button Editing UX**: Tapping the top-right checkmark now properly ends editing by removing focus, hiding the keyboard, and clearing the cursor state.
- **Audio Embed Cleanup**: Deleting a voice recording now removes its embedded references from note variants and local editor history.

## [1.0.49] - 2026-03-25

### Changed
- **Version Bump**: Updated app versions and build numbers for the release build.

## [1.0.48] - 2026-03-24

### Changed
- **Version Bump**: Synchronized app versions and build numbers across all release targets.

## [1.0.44] - 2026-03-15

### Changed
- **Version Bump**: Updated app versions and build numbers across all platforms.

## [1.0.43] - 2026-03-14

### Fixed
- **Home Screen Taps After Resume**: Improved tap handling after app background/restore so dock and other buttons respond immediately.

## [1.0.42] - 2026-03-14

### Changed
- **Version Bump**: Updated app versions and build numbers across all platforms for the next release.

## [1.0.41] - 2026-03-14

### Fixed
- **Editor Input Stability**: Prevented recent text from being rolled back during autosave/state sync, which could dismiss the keyboard, drop the first character after a newline, or close the keyboard after a short pause.

## [1.0.35] - 2026-03-04

### Changed
- **Version Bump**: Updated project versions and build numbers across all platforms.

## [1.0.34] - 2026-02-24

### Added
- **First-Install Demo Notes**: Restored the two starter demo cards on fresh installs with one-time seeding and duplicate protection.

### Changed
- **Custom AI Error UX**: Added a universal provider error in editor flows with an `Open Settings` action button.
- **Agent Mode Gate Copy**: Enforced clear Vaulto-only messaging when trying to enable Agent Mode with Custom AI.

### Fixed
- **Sync Lock Row**: Prevented `Off` status + toggle from appearing alongside `Unlock`; locked state now shows only `Locked` + `Unlock`.
- **Provider-Neutral Errors**: Removed `OpenAI` wording from missing-key errors for Custom AI provider flows.

## [1.0.33] - 2026-02-23

### Fixed
- **Sync Settings UX**: Fixed a bug where a switch was shown instead of the "Unlock" button when the sync vault was locked but sync was disabled.


All notable changes to this project will be documented in this file.

## [1.0.32] - 2026-02-23

### Fixed
- **Checklist Enter Behavior**: Fixed a bug where pressing Enter on checkbox items could create a phantom empty line.
- **Checklist Input Stability**: Removed duplicate-word side effects around Enter handling in checkbox rows.
- **Keyboard UX in Checklist**: Kept the keyboard open when creating the next checkbox item.

## [1.0.30] - 2026-02-21

### Added
- **Premium Delete Confirmation Dialog**: A redesigned, vibrant deletion prompt with smooth animations (`Animated.spring`), larger icons, and a modern top-accent aesthetic.
- **Unified Deletion UI**: Replaced native `Alert.alert` calls for recording deletions with the custom premium dialog for a consistent user experience.

### Changed
- **Toast Position**: Moved the toast notification higher (`bottom: 180`) to ensure it's not obscured by the keyboard or other UI elements.
- **showToast Utility**: Added support for custom durations in the `showToast` helper function.

### Fixed
- **Grammar Check Typo**: Corrected "Prefect! No grammar error founds" to "Perfect! No grammar errors found".
- **Code Integrity**: Resolved several syntax and scope issues in `NoteEditScreen.tsx`.
