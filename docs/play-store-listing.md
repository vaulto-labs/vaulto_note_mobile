# Google Play: страница приложения и Data safety

Краткое и полное описание en-US/ru-RU изменены 2026-12-17: без обещаний «ничего никуда не отправляется» —
первая заметка по умолчанию расшифровывается в облаке после согласия. Название приложения не менялось
(решение владельца 2026-12-17). Наблюдение на будущее: по запросам с «offline» Google Play поднимает
приложения с этим словом в названии.
Переводы в `play-store-translations.json` ещё со старыми формулировками: обновить перед загрузкой в Console.
Тексты сверены с кодом версии 1.0.83: только то, что приложение реально умеет.
Блок про рукописный ввод и рисование добавлен 2026-12-15 по коду 1.0.119. Тексты только для Google Play:
распознавание рукописи и PDF пока работают только на Android, в App Store их не переносить.
Ограничения: обычная запись до 5 минут, режим встречи до 60 минут (Android),
end-to-end шифрование синхронизации включается пользователем (не по умолчанию).

---

## 1. Data safety (Безопасность данных)

### Шаг «Сбор и безопасность данных»

| Вопрос | Ответ |
|---|---|
| Собирает ли приложение пользовательские данные или передаёт их третьим лицам? | **Да** |
| Все ли данные шифруются при передаче? | **Да** (только HTTPS, `src/utils/env.ts` запрещает http в релизе) |
| Можно ли запросить удаление данных? | **Да** — в приложении (Настройки → Удалить аккаунт) и по ссылке `https://vaultonote.com/delete-account` |
| Способы входа | Имя пользователя и пароль, Google (OAuth), другие (гостевой режим без аккаунта) |

### Шаг «Типы данных»

Ничего не **передаётся третьим лицам**: RevenueCat, облачный AI-провайдер и хранилище
S3 работают как обработчики данных от имени разработчика — Google это передачей не считает.
Нет рекламы, нет аналитики, нет SDK отчётов о сбоях.

| Категория → тип | Собирается | Временно (ephemeral) | Обязательно? | Цели |
|---|---|---|---|---|
| Личная информация → **Адрес электронной почты** | Да | Нет | Необязательно (можно пользоваться без аккаунта) | Функциональность приложения, Управление аккаунтом |
| Личная информация → **Имя** | Да | Нет | Необязательно | Управление аккаунтом |
| Личная информация → **Идентификаторы пользователя** | Да | Нет | Необязательно | Функциональность приложения, Управление аккаунтом |
| Финансовая информация → **История покупок** | Да | Нет | Необязательно | Функциональность приложения, Управление аккаунтом |
| Аудио → **Голосовые или звуковые записи** | Да | Нет (хранятся при синхронизации) | Необязательно (расшифровка может идти на телефоне, синхронизацию можно выключить) | Функциональность приложения |
| Действия в приложении → **Другой пользовательский контент** (тексты заметок) | Да | Нет (хранятся при синхронизации) | Необязательно | Функциональность приложения |
| Идентификаторы устройства → **Идентификаторы устройства или другие** | Да | Нет | Обязательно (гостевая сессия по ключу устройства) | Функциональность приложения, Предотвращение мошенничества (лимиты бесплатного тарифа) |

Почему так, по коду:
- e-mail, имя — регистрация и вход (`src/api/auth.ts`), передаются в RevenueCat (`SubscriptionContext.tsx`: `setEmail`, `setDisplayName`).
- идентификатор устройства — `authApi.anonymousAuth(deviceId)` для гостей (`AuthContext.tsx`).
- аудио — облачная расшифровка (`TranscriptionService.ts`) и синхронизация записей в S3 (`SyncService.ts`; без E2EE файл грузится как есть).
- тексты заметок — синхронизация (`api/notes.ts`) и AI-функции (`AIService.ts`). Без E2EE сервер хранит их с серверным шифрованием, поэтому «временная обработка» здесь неприменима.
- **Не указываем**: заметки и аудио при включённом E2EE (разработчик не может их прочитать — Google разрешает не декларировать), локальные данные, которые не покидают телефон, данные on-device AI.

### Значки
- «Независимая проверка безопасности» — нет (пока нет MASA-аудита).

---

## 2. Тексты страницы

### English (en-US, default)

**App name (30):**
```
Vaulto: Private AI Voice Notes
```

**Short description (80):**
```
Voice notes that work in airplane mode. Choose on-device or cloud AI.
```

**Full description:**
```
Talk. Vaulto turns it into clean, organized notes — and keeps them private.

Vaulto is a voice notes app with AI for people who think faster than they type. Record a thought, a to-do list, a plan or a whole meeting, and get readable text in seconds. AI tidies it up, pulls out tasks with reminders and answers questions about everything you've saved.

Unlike most AI note apps, Vaulto can run completely on your phone. Download the speech and AI models once, and they work offline, even in airplane mode. You choose where a recording is processed: on your phone or in the cloud, and the app asks before it sends anything to cloud AI for the first time.

🎙 VOICE TO TEXT IN SECONDS
• Tap the mic, speak, done — accurate transcription in 99 languages
• Free on-device transcription (Whisper) with no monthly minute limit — no internet needed
• Live dictation right inside a note
• Agent mode: say "make this a shopping list" and get a checklist

✍️ HANDWRITING & DRAWING
• Made for tablets: low-latency ink that keeps up with the pen, like paper
• Write and sketch with a stylus or your finger: pen, pencil, highlighter, shapes
• Handwriting is read on your device: search finds handwritten words, the AI understands them, and the lasso turns them into typed text
• Write on photos and PDF pages
• Record while you write, then tap any line to hear what was said at that moment
• Share a drawing as a PDF or an image

📋 MEETING NOTES
• Record meetings and lectures up to 60 minutes
• Get a summary, key points, decisions, an action checklist and open questions

✨ AI THAT WORKS FOR YOU
• Fix grammar, summarize, make it professional, simplify, structure — one tap
• Your own AI instructions: "shorter, with a to-do list"
• Find tasks: pulls action items and deadlines out of a note — set a reminder or add them to your calendar
• Ask your notes: chat with everything you've written, with links to the source notes
• Weekly summary of what you captured
• Every AI edit is saved as a version — compare with the original and switch back anytime

⚡ CAPTURE FROM ANYWHERE
• Home-screen widget: record, write or ask in one tap
• Quick Settings tile to start recording from anywhere
• Share to Vaulto: text, links and audio files from any app become notes

🗂 ORGANIZED
• #tags right in the text, with a filter row
• Trash keeps deleted notes for 30 days
• Pin notes, fast search across notes and versions
• Import from Google Keep, Markdown or text files; export everything as Markdown

🔒 PRIVACY YOU CONTROL
• Offline AI on your phone: with "Only on this device" on, recordings and text are not uploaded for processing
• Optional end-to-end encrypted sync — only you hold the key, not us
• Protected notes never leave the device unencrypted
• No ads. No tracking. No selling your data.

📝 A CALM, FOCUSED EDITOR
• Rich text, headings, checklists and Markdown
• Dark theme, tablet layouts, 10 interface languages

PERFECT FOR
• Capturing ideas while walking or driving
• Meetings, lectures and interviews
• Handwritten lecture notes and sketches on a tablet with a stylus
• To-do lists, shopping lists and plans in one breath
• People with ADHD who lose thoughts before they can type them
• Anyone who wants AI without giving their notes to the cloud

Free to start: on-device transcription and offline AI are free. Vaulto AI Pro adds more cloud transcription minutes and more cloud AI. Sync and end-to-end encryption are free with any account.

Your thoughts belong to you.
```

**Release notes (What's new):**
```
• Handwriting and drawing: write with a stylus or finger on notes, photos and PDFs
• Handwriting search and lasso to typed text, right on your device
• Tablet layouts and rotation support
• Dark theme, undo for deletes, haptics
• Offline AI on your phone: transcription, AI edits and chat with your notes without internet
• Find tasks: deadlines from your notes straight to your calendar
```

### Русский (ru-RU)

**Название (30):**
```
Vaulto: голосовые заметки с ИИ
```

**Краткое описание (80):**
```
Голосовые заметки, которые работают в авиарежиме. ИИ на телефоне или в облаке.
```

**Полное описание:**
```
Говорите — Vaulto превращает речь в аккуратные заметки и хранит их приватно.

Vaulto — голосовые заметки с ИИ для тех, кто думает быстрее, чем печатает. Надиктуйте мысль, список дел, план или целую встречу и через пару секунд получите читаемый текст. ИИ приведёт его в порядок, найдёт задачи с напоминаниями и ответит на вопросы по всем вашим заметкам.

В отличие от большинства ИИ-приложений, Vaulto может работать целиком на телефоне. Скачайте модели распознавания речи и ИИ один раз, и они работают офлайн, даже в авиарежиме. Вы выбираете, где обрабатывать запись: на телефоне или в облаке, и перед первой отправкой в облачный ИИ приложение спрашивает разрешение.

🎙 ГОЛОС В ТЕКСТ ЗА СЕКУНДЫ
• Нажали на микрофон, сказали — готово. Точная расшифровка на 99 языках
• Бесплатная расшифровка на телефоне (Whisper) без лимита минут, без интернета
• Диктовка прямо в заметку
• Режим агента: скажите «сделай из этого список покупок» — получите чек-лист

✍️ РУКОПИСНЫЙ ВВОД И РИСОВАНИЕ
• Создано для планшетов: линия успевает за пером, как на бумаге
• Пишите и рисуйте стилусом или пальцем: ручка, карандаш, маркер, фигуры
• Почерк распознаётся на устройстве: поиск находит написанные от руки слова, ИИ их понимает, а лассо превращает их в печатный текст
• Пишите поверх фото и страниц PDF
• Записывайте звук, пока пишете, а потом нажмите на любую строку — услышите, что говорилось в этот момент
• Делитесь рисунком как PDF или картинкой

📋 ПРОТОКОЛЫ ВСТРЕЧ
• Запись встреч и лекций до 60 минут
• Итог, ключевые мысли, решения, список задач и открытые вопросы

✨ ИИ, КОТОРЫЙ ПОМОГАЕТ
• Исправить ошибки, сократить, сделать деловым, упростить, структурировать — в одно касание
• Свои инструкции для ИИ: «короче и со списком дел»
• Поиск задач: находит дела и сроки в заметке — поставьте напоминание или добавьте в календарь
• Вопросы по заметкам: чат по всему, что вы записали, со ссылками на источники
• Еженедельная сводка ваших заметок
• Каждая правка ИИ сохраняется как версия — сравните с оригиналом и вернитесь в любой момент

⚡ ЗАПИСЬ ИЗ ЛЮБОГО МЕСТА
• Виджет на главном экране: запись, заметка или вопрос в одно касание
• Плитка в быстрых настройках — запись откуда угодно
• «Поделиться в Vaulto»: текст, ссылки и аудиофайлы из любого приложения становятся заметками

🗂 ВСЁ ПО ПОЛОЧКАМ
• #теги прямо в тексте и фильтр по ним
• Корзина хранит удалённые заметки 30 дней
• Закрепление заметок, быстрый поиск по заметкам и версиям
• Импорт из Google Keep, Markdown и текстовых файлов; экспорт всего в Markdown

🔒 ПРИВАТНОСТЬ В ВАШИХ РУКАХ
• ИИ на телефоне работает офлайн: в режиме «Только на этом устройстве» записи и текст не отправляются на обработку
• Синхронизация со сквозным шифрованием (включается в настройках) — ключ только у вас
• Защищённые заметки никогда не покидают устройство в открытом виде
• Без рекламы, без слежки, без продажи данных

📝 СПОКОЙНЫЙ РЕДАКТОР
• Форматирование, заголовки, чек-листы и Markdown
• Тёмная тема, режим для планшетов, 10 языков интерфейса

ДЛЯ ЧЕГО
• Записывать идеи на прогулке или за рулём
• Встречи, лекции и интервью
• Рукописные конспекты и наброски на планшете со стилусом
• Списки дел и покупок, планы — на одном дыхании
• Людям с СДВГ, которые теряют мысль, пока её печатают
• Всем, кто хочет ИИ, но не хочет отдавать свои заметки в облако

Начать можно бесплатно: расшифровка на телефоне и офлайн-ИИ бесплатны. Vaulto AI Pro добавляет больше минут облачной расшифровки и больше облачного ИИ. Синхронизация и сквозное шифрование бесплатны с любым аккаунтом.

Ваши мысли принадлежат только вам.
```

---

## 3. Скриншоты

Предложение: первым скриншотом на телефоне ставить «Works in airplane mode.» — это главное отличие от конкурентов.
Актуальный порядок, заголовки и планшетный набор — в `store/google-play/README.md`.
Рукопись: телефон — `03_handwriting` («Write it. Draw it.» / «Пишите. Рисуйте.») и feature graphic;
планшеты 7" и 10" — весь набор `<lang>/tablet/` (рукопись, PDF и фото, запись во время письма).

---

## 4. Прочее в Console
- Категория: **Работа (Productivity)** — установлено 2026-10-02.
- Теги: Блокноты, Запись аудио, Конфиденциальность и безопасность, Личные помощники, Саморазвитие — установлено 2026-10-02.
- Переводы страницы на 27 других языков: `docs/play-store-translations.json` (отправлены на проверку 2026-10-02).
- Данные разработчика: проверить адрес (индекс 184592 — российский, страна указана Kyrgyzstan) и имя латиницей.
- Ссылка на удаление аккаунта (Контент приложения → Удаление аккаунта): `https://vaultonote.com/delete-account`.
