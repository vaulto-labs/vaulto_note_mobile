/**
 * What the phone's own language model may be asked about a phrase the rules
 * (utils/instantVoice) did not carry out: "Напиши поздравление маме", "Make it
 * shorter", "Füge Käse hinzu", "明天九点提醒我给妈妈打电话".
 *
 * Two locks against taking dictation for a request, both needed:
 * 1. `requestActions` (words only): the phrase must open with a request and name what
 *    it is about ("write an email", not "write to Bob"). Most dictation stops here
 *    and costs no time.
 * 2. The model picks among the actions left, "dictation" always being one of them, and
 *    `readRequestAnswer` drops whatever the words or the note do not back up.
 *
 * The model only reads. Changes of a list go through the same code as the rules, as
 * the phrase the rules know ("Add Käse to the list"); days and hours are worked out by
 * utils/spokenReminder.
 *
 * Pure (no app imports), so tests can load it.
 */
import { applyInstantChange } from './instantVoice';
import { normalizeChecklistCommandText, parseChecklistItemsForCommandFallback, transcriptMentionsChecklistItem } from './checklistVoiceCommand';
import { capitalizeItem } from './dictationCleanup';
import { readSpokenMoment, type SpokenReminder } from './spokenReminder';
import { deviceCommandGate } from './voiceCommand';

export type RequestAction =
    | 'dictation'
    /** Something new: a letter, a poem, a plan, a list nobody dictated. */
    | 'write'
    /** The open note reworked: translated, shortened, corrected. */
    | 'change'
    | 'checklist'
    | 'list'
    | 'add'
    | 'remove'
    | 'tick'
    | 'remind'
    | 'rename';

const START = '(?<![\\p{L}\\p{N}])';
const END = '(?![\\p{L}\\p{N}])';
const rx = (source: string): RegExp => new RegExp(source, 'iu');

/** Longest request: more than this is dictation. */
const MAX_WORDS = 40;
const wordCount = (text: string): number => {
    const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
    // About two characters a word in Chinese and Japanese.
    return cjk > 0 ? Math.ceil(cjk / 2) : text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
};

/** What may stand before a request: hesitations, politeness, the app's name. */
const OPENING = '^(?:(?:э+(?:-э+)*|эм+|u+h+|u+m+|äh+m*|euh+|ну|а|и|так|вот|слушай|привет|пожалуйста|vaulto|будь\\s+добра?|(?:ты\\s+)?(?:можешь|можете|мог(?:ла)?\\s+бы)(?:\\s+ты)?|please|ok|okay|окей|hey|hi|so|now|and|also|(?:can|could|would|will)\\s+you|i\\s+(?:want|need)\\s+you\\s+to|bitte|(?:kannst|könntest)\\s+du|por\\s+favor|(?:puedes|podrías)|s[\'’]il\\s+te\\s+pla[iî]t|(?:peux|pourrais)[\\s-]tu|(?:você\\s+)?(?:pode|poderia)|من\\s+فضلك|لو\\s+سمحت)(?![\\p{L}\\p{N}\'’-])[\\s,،]*|(?:请|請|麻烦你?|帮我|幫我)[\\s,，]*)*';
/** Russian asks politely with an infinitive: "можешь написать…" is "напиши…". On its own ("Написать маме") it is a to-do line. */
const POLITE_REGEX = rx(`^(?:\\p{L}+[\\s,]+){0,3}?(?:можешь|можете|мог(?:ла)?\\s+бы)${END}`);
const IMPERATIVES: Record<string, string> = {
    написать: 'напиши', сочинить: 'сочини', придумать: 'придумай', составить: 'составь', подготовить: 'подготовь', предложить: 'предложи', сформулировать: 'сформулируй',
    объяснить: 'объясни', рассказать: 'расскажи', подсказать: 'подскажи', перевести: 'переведи', сократить: 'сократи', исправить: 'исправь', переписать: 'перепиши', сделать: 'сделай',
};
/** The request itself, without what stands before it. */
const opened = (text: string): string => {
    const said = text.replace(rx(OPENING), '').trim();
    const verb = said.match(/^\p{L}+/u)?.[0] ?? '';
    return POLITE_REGEX.test(text) && IMPERATIVES[verb.toLowerCase()] ? IMPERATIVES[verb.toLowerCase()] + said.slice(verb.length) : said;
};

// ─── Something new ──────────────────────────────────────────────────────────

/** A text somebody can be asked to write. */
const TEXT_NOUNS = [
    // ru
    'письм\\p{L}*', 'имейл\\p{L}*', 'e-?mail\\p{L}*', 'сообщени\\p{L}*', 'смс', 'поздравлени\\p{L}*', 'открытк\\p{L}*', 'тост(?:а|ы)?', 'стих\\p{L}*', 'стишок', 'песн\\p{L}*', 'речь', 'сказк\\p{L}*', 'истори[юяи]', 'рассказ\\p{L}*',
    'приглашени\\p{L}*', 'объявлени\\p{L}*', 'пост(?:а|ы|ов)?', 'стать[юия]', 'резюме', 'отзыв\\p{L}*', 'ответ', 'эссе', 'сочинени\\p{L}*', 'рецепт\\p{L}*', 'меню', 'план\\p{L}*', 'расписани\\p{L}*', 'программу\\s+тренировок', 'иде[июяй]\\p{L}*',
    'вариант\\p{L}*', 'назван\\p{L}*', 'слоган\\p{L}*', 'заголов\\p{L}*', 'анекдот\\p{L}*', 'шутк\\p{L}*', 'загадк\\p{L}*', 'заявлени\\p{L}*', 'жалоб\\p{L}*', 'описани\\p{L}*', 'благодарност\\p{L}*', 'извинени\\p{L}*', 'вопрос(?:ы|ов)', 'инструкци\\p{L}*', 'список', 'чек-?\\s?лист',
    // en
    'emails?', 'e-mails?', 'letters?', 'messages?', 'notes?\\s+(?:to|for)', 'greetings?', 'birthday\\s+(?:card|wish(?:es)?|message)', 'wish(?:es)?', 'toasts?', 'poems?', 'songs?', 'haikus?', 'speech(?:es)?', 'story', 'stories', 'invitations?', 'announcements?', 'posts?', 'articles?', 'captions?',
    'cover\\s+letter', 'reviews?', 'reply', 'response', 'essays?', 'recipes?', 'menus?', '(?:\\p{L}+\\s+)?plans?', 'schedules?', 'itinerar(?:y|ies)', 'ideas?', 'names?', 'titles?', 'slogans?', 'jokes?', 'complaints?', 'descriptions?', 'apolog(?:y|ies)', 'questions?', 'instructions?', 'outlines?', '(?:check)?lists?',
    // de, es, fr, pt
    'brief', 'nachricht', 'gedicht', 'glückwunsch\\p{L}*', 'geburtstags\\p{L}+', 'einladung', 'rede', 'geschichte', 'rezept', '\\p{L}*plan', 'ideen', 'antwort', '\\p{L}*liste',
    'carta', 'correo', 'mensaje', 'felicitación', 'poema', 'invitación', 'discurso', 'historia', 'cuento', 'receta', 'ideas', 'respuesta', 'lista',
    'lettre', 'message', 'mail', 'courriel', 'poème', 'invitation', 'discours', 'histoire', 'recette', 'idées', 'réponse', 'liste',
    'mensagem', 'convite', 'história', 'receita', 'plano', 'ideias', 'resposta', 'felicitações', 'parabéns',
].join('|');

/** Asks for a text by its verb: only with one of the nouns close after it. */
const WRITE_VERBS = [
    'напиши(?:те)?', 'сочини(?:те)?', 'придумай(?:те)?', 'составь(?:те)?', 'подготовь(?:те)?', 'набросай(?:те)?', 'сгенерируй(?:те)?', 'предложи(?:те)?', 'подбери(?:те)?', 'дай(?:те)?', 'сделай(?:те)?', 'создай(?:те)?', 'расскажи(?:те)?', 'подскажи(?:те)?', 'сформулируй(?:те)?',
    'write', 'draft', 'compose', 'come\\s+up\\s+with', 'generate', 'suggest', 'give', 'make', 'create', 'prepare', 'tell', 'brainstorm',
    'schreib(?:e|en\\s+sie)?', 'verfasse?', 'formulier(?:e)?', 'erstelle?', 'mach(?:e)?', 'gib', 'erfinde?',
    'escr[ií]be(?:me|le|nos)?', 'escriba', 'redacta', 'haz(?:me|nos)?', 'dame', 'inventa', 'crea',
    '[ée]cris(?:-moi|-nous|-lui)?', 'rédige(?:-moi)?', 'fais(?:-moi|-nous)?', 'donne(?:-moi|-nous)?', 'invente', 'crée(?:-moi)?',
    'escrev[ea]', 'redija', 'redige', 'faz', 'faça', 'cria', 'crie', 'dá-me', 'inventa',
].join('|');
/** Between the verb and the noun: to whom, how, which. English names a new text with "a": "write the report" is a task. */
const BETWEEN = '(?:[\\s,]+(?!(?:the|that|this|my|your|his|her|der|den|dem|el|la|le|o|и|and|как|когда|если|что|чтобы|где|куда|what|when|if|how|why|to)(?![\\p{L}]))[\\p{L}\\p{N}’\'-]+){0,4}?[\\s,]+';
const WRITE_REGEX = rx(`^(?:${WRITE_VERBS})${END}${BETWEEN}(?:${TEXT_NOUNS})${END}`);
/**
 * Give, make, tell: everyday words, so only what is asked for oneself, with nothing but a
 * number or an adjective before the text: "Дай рецепт борща", not "Дай Мише рецепт от врача".
 */
const EVERYDAY_RU_REGEX = rx('^(?:дай|сделай|создай|расскажи|подскажи|предложи|подбери|подготовь)(?:те)?\\s');
const EVERYDAY_RU_TEXT_REGEX = rx(`^\\p{L}+(?:\\s+(?:мне|нам|пожалуйста|ещё|еще))*(?:\\s+(?:\\d+|дв[ае]|три|четыре|пять|шесть|семь|восемь|десять|несколько|пару|\\p{L}+(?:ый|ий|ой|ую|юю|ое|ее|ые|ие|ых|их)))*\\s+(?:${TEXT_NOUNS})${END}`);
/** The same in English, where names are written with a capital: "Tell Anna a story". */
const EVERYDAY_EN_TO_OTHERS_REGEX = /^(?:[Ss]uggest|[Gg]ive|[Mm]ake|[Cc]reate|[Pp]repare|[Tt]ell)\s+(?:him|her|them|\p{Lu}\p{L}+)\s+(?:an?|some|the)\s/u;
/** "Mach die Liste fertig", "Faz a lista": a text that is already there. */
const KNOWN_TEXT_REGEX = rx('^(?:mach(?:e)?|erstelle?|schreibe?|gib|haz|crea|prepara|dame|escribe|fais|donne|[ée]cris|prépare|crée|faz|faça|cria|crie|escreve|prepare)\\s+(?:die|das|den|la|el|los|las|le|les|a|o|as|os)\\s');

/** English and its relatives: a new text comes with an article, a number or no word at all in the plural. */
const EN_NEW_TEXT_REGEX = rx(`^(?:write|draft|compose|generate|brainstorm|come\\s+up\\s+with|suggest|give|make|create|prepare|tell)(?:\\s+(?:me|us|(?:him|her|them)(?=\\s+an?\\s)|\\p{Lu}\\p{L}+(?=\\s+an?\\s)))?\\s+(?:an?|some|\\d+|two|three|four|five|six|seven|ten|another|(?:\\p{L}+\\s+)?(?:ideas|names|titles|jokes|questions|slogans))${END}`);

/** "Объясни, что такое инфляция", "Explain how a loan works": knowledge asked for, not a matter between people. */
const EXPLAIN_REGEXES = [
    rx('^(?:объясни|расскажи|подскажи)(?:те)?(?:\\s+мне)?(?:\\s+(?:просто|кратко|коротко|простыми\\s+словами))?[\\s,]+(?:что\\s+(?:такое|значит|означает)|кто\\s+так(?:ой|ая|ие)|(?:как|почему)\\s+(?:работа|устро|образу|происход|появля)\\p{L}*|в\\s+ч[её]м\\s+(?:разница|отличие)|чем\\s+отлича\\p{L}+)\\s'),
    rx('^(?:explain|tell\\s+me)(?:\\s+to\\s+me)?(?:\\s+(?:briefly|simply|in\\s+simple\\s+words))?[\\s,]+(?:what\\s+(?:an?|is|are|does)|who\\s+(?:was|is)|how\\s+(?:an?\\s+|the\\s+)?\\p{L}+(?:\\s+\\p{L}+)?\\s+works?|the\\s+difference\\s+between|why\\s+the)(?:\\s|$)'),
];

const LANGUAGE_NAME = '(?:английск|немецк|французск|испанск|итальянск|китайск|японск|русск|казахск|турецк|польск|украинск|арабск|португальск|хинди|корейск|грузинск)\\p{L}*|(?:english|german|french|spanish|italian|chinese|japanese|russian|kazakh|turkish|polish|ukrainian|arabic|portuguese|hindi|korean)|(?:englische?|deutsche?|französische?|spanische?|italienische?|russische?)|(?:inglés|alemán|francés|español|italiano|ruso)|(?:l[\'’])?(?:anglais|allemand|français|espagnol|italien|russe)|(?:inglês|alemão|francês|espanhol|português|russo)';
/** "Переведи на английский: я буду завтра": the text to translate is in the phrase. */
const TRANSLATE_GIVEN_REGEX = rx(`^(?:переведи(?:те)?|translate|übersetze?|traduce|traduis|traduz)\\s+(?:(?:на|to|into|ins|al|en|para(?:\\s+o)?)\\s+)?(?:${LANGUAGE_NAME})(?:\\s+(?:язык|фразу))?\\s*[:,«"“]\\s*\\p{L}`);

/** Chinese, Japanese, Hindi and Arabic. */
const WRITE_OTHER_REGEXES = [
    /^(?:给[^，。]{1,8})?(?:写|起草|编|想|做|列|推荐)(?:[一两三四五六七八九十几\d]*[个首封篇段条份张些])[^，。]{0,24}(?:信|邮件|诗|祝福|贺词|贺卡|短信|消息|故事|文案|计划|方案|菜谱|食谱|发言|演讲|邀请|主意|点子|名字|标题|清单|笑话)/u,
    /(?:手紙|メール|詩|お祝い|メッセージ|物語|レシピ|計画|プラン|スピーチ|招待状|アイデア|リスト)(?:の文(?:章)?)?を(?:[^、。]{0,8})?(?:書いて|作って|考えて|作成して)(?:ください|くれ(?:る|ない)?|ちょうだい)?[。！]?$/u,
    /(?:पत्र|चिट्ठी|ईमेल|कविता|संदेश|मैसेज|शुभकामना\S*|बधाई\S*|कहानी|भाषण|योजना|रेसिपी|सूची)\s+(?:\S+\s+){0,2}?(?:लिखो|लिखिए|लिख\s+द(?:ो|ीजिए)|बनाओ|बनाइए|बना\s+द(?:ो|ीजिए))[।.]?$/u,
    /^(?:[اأ]كتب(?:ي)?|[اأ]لف|اقترح)\s+(?:لي\s+)?(?:\S+\s+){0,2}?(?:رسالة|بريد\S*|إيميل|قصيدة|تهنئة|قصة|خطاب\S*|خطة|دعوة|أفكار|وصفة|قائمة)/u,
];

/** The task is somebody's, with a date to it, or goes on to another task: a plan or a message, not a request. */
const SOMEBODYS_TASK_REGEXES = [
    // "Напиши отчёт до пятницы", "Draft a proposal by Friday", "Write a post tomorrow"
    rx(`${START}(?:до|к)\\s+(?:утр[ау]|вечера?|вечеру|обед[ау]|завтра|конц[ау]|понедельник\\p{L}*|вторник\\p{L}*|сред[ыеу]|четверг\\p{L}*|пятниц\\p{L}*|суббот\\p{L}*|воскресень\\p{L}*|\\d{1,2}(?:[-\\s]?(?:го|му|числ\\p{L}*))?)${END}`),
    rx(`${START}(?:by|before|until)\\s+(?:tomorrow|tonight|noon|monday|tuesday|wednesday|thursday|friday|saturday|sunday|the\\s+(?:end|meeting|deadline)|next|end\\s+of|\\d)`),
    rx(`${START}(?:tomorrow|tonight|today|later|next\\s+week|this\\s+(?:week|afternoon|evening)|завтра|сегодня|потом|позже|вечером)[\\s.!]*$`),
    // "Come up with a plan, that was the task": the words go on about it
    rx('[,.]\\s*(?:(?:that|this|it|which)\\s+(?:was|is|were|has|had|would|will|sounds)|это|так\\s+(?:сказал|просил)\\p{L}*|если|пока|а\\s+то)(?![\\p{L}])'),
    // "Write an apology and drop it at their door", "Tell me a story, he begged"
    rx(`${START}(?:and\\s+\\p{L}+\\s+(?:it|them|him|her)|и\\s+\\p{L}+[йь](?:те)?\\s+(?:его|е[её]|их))${END}|,\\s*(?:he|she|they)\\s+\\p{L}+`),
    // "…и отправь Марине", "and send it to Anna"
    rx(`(?:,|${START}(?:и|а\\s+потом|потом|затем|and|then|und|y|et|e))\\s+(?:отправь|отправить|скинь|пришли|перешли|покажи|позвони|принеси|согласуй|распечатай|купи|send|email\\s+it|share|show|call|print|bring|post\\s+it|submit|buy|schick\\p{L}*|envía\\p{L}*|envoie\\p{L}*|envia\\p{L}*)${END}`),
    // "Напиши мне, как доедешь", "Write to me when you get there"
    rx(`^\\p{L}+(?:\\s+(?:мне|нам|ему|ей|им|маме|папе))?[\\s,]+(?:как|когда|если|что|чтобы|где|куда|когда)${END}`),
];

const asksToWrite = (said: string): boolean => {
    if (WRITE_OTHER_REGEXES.some((regex) => regex.test(said))) return true;
    if (EXPLAIN_REGEXES.some((regex) => regex.test(said))) return true;
    if (TRANSLATE_GIVEN_REGEX.test(said)) return true;
    if (!WRITE_REGEX.test(said) || KNOWN_TEXT_REGEX.test(said)) return false;
    if (EVERYDAY_EN_TO_OTHERS_REGEX.test(said)) return false;
    if (EVERYDAY_RU_REGEX.test(said) && !EVERYDAY_RU_TEXT_REGEX.test(said)) return false;
    if (/^(?:write|draft|compose|generate|suggest|give|make|create|prepare|tell|brainstorm|come)\s/iu.test(said) && !EN_NEW_TEXT_REGEX.test(said)) return false;
    return !SOMEBODYS_TASK_REGEXES.some((regex) => regex.test(said));
};

// ─── The open note reworked ─────────────────────────────────────────────────

const NOTE_RU = '(?:(?:весь|всю|вс[её]|этот|эту|мой|мою|данный)\\s+)*(?:текст|заметку|запись|письмо|сообщение|это|его|е[её]|вс[её])';
const NOTE_EN = '(?:(?:the|this|my|whole|entire)\\s+)*(?:text|note|message|letter|email|it|this|everything)';
const HOW_RU = '(?:покороче|короче|подлиннее|длиннее|проще|попроще|понятнее|вежливее|официальнее|формальнее|дружелюбнее|теплее|веселее|грамотнее|красивее|лучше|кратким|коротким|официальным|более\\s+\\p{L}+|в\\s+\\p{L}+\\s+(?:стиле|тоне)|(?:на|до)\\s+(?:пару\\s+|\\p{L}+\\s+|\\d+\\s+)?(?:предложени\\p{L}*|слов\\p{L}*|абзац\\p{L}*|строк\\p{L}*))';
const HOW_EN = '(?:(?:a\\s+(?:bit|little)\\s+|much\\s+)?(?:shorter|longer|simpler|clearer|friendlier|warmer|better|nicer|politer|funnier|(?:more|less)\\s+\\p{L}+|formal|casual|polite|concise)|(?:in|to|into)\\s+(?:a\\s+)?(?:\\p{L}+\\s+)?(?:sentences?|words|paragraphs?|lines?|(?:\\p{L}+\\s+)?(?:tone|style)))';
const MISTAKES = '(?:(?:все\\s+)?(?:ошибки|опечатки|пунктуацию|орфографию|грамматику)|(?:the\\s+|all\\s+(?:the\\s+)?|any\\s+)?(?:mistakes|typos|errors|spelling|grammar|punctuation)(?:\\s+and\\s+(?:spelling|grammar|punctuation|typos))?)';
/** The whole phrase is the request; "Сократи расходы", "Fix the tap" name something else. */
const CHANGE_REGEXES = [
    rx(`^переведи(?:те)?(?:\\s+${NOTE_RU})?\\s+(?:на|с\\s+\\p{L}+\\s+на)\\s+(?:${LANGUAGE_NAME})(?:\\s+язык)?$`),
    rx(`^(?:сократи|перепиши|перефразируй|отредактируй|улучши|упрости|исправь|причеши|проверь|сделай|резюмируй|дополни|продолжи)(?:те)?(?:\\s+(?:${NOTE_RU}|мой\\s+текст))(?:\\s+${HOW_RU})?$`),
    rx(`^(?:сократи|перепиши|сделай|упрости)(?:те)?\\s+${HOW_RU}$`),
    rx(`^(?:исправь|проверь|поправь)(?:те)?\\s+${MISTAKES}(?:\\s+в\\s+(?:тексте|заметке|письме))?$`),
    rx('^(?:сделай|напиши|подведи|дай)(?:те)?\\s+(?:краткое\\s+содержание|краткий\\s+пересказ|резюме|итог|краткую\\s+выжимку|выжимку)(?:\\s+(?:этой\\s+|этого\\s+)?(?:заметки|текста|записи|письма))?$'),
    rx(`^translate(?:\\s+${NOTE_EN})?\\s+(?:to|into)\\s+(?:${LANGUAGE_NAME})$`),
    rx(`^(?:shorten|rewrite|rephrase|summari[sz]e|proofread|simplify|improve|polish|expand|fix|correct|edit|continue)\\s+${NOTE_EN}(?:\\s+${HOW_EN})?$`),
    rx(`^make\\s+${NOTE_EN}\\s+(?:sound\\s+)?${HOW_EN}$`),
    rx(`^(?:fix|correct|check)\\s+${MISTAKES}(?:\\s+in\\s+(?:the|this|my)\\s+(?:text|note|message|letter|email))?$`),
    // de, es, fr, pt
    rx(`^übersetze?(?:\\s+(?:das|es|den\\s+text|die\\s+notiz|alles))?\\s+(?:ins|auf)\\s+(?:${LANGUAGE_NAME})$`),
    rx('^(?:kürze?|korrigiere?|verbessere?|vereinfache?)\\s+(?:das|es|den\\s+text|die\\s+notiz|die\\s+fehler)$|^mach(?:e)?\\s+(?:es|das|den\\s+text|die\\s+notiz)\\s+(?:kürzer|länger|förmlicher|einfacher|freundlicher)$|^fasse?\\s+(?:das|es|den\\s+text|die\\s+notiz)\\s+zusammen$'),
    rx(`^tradu(?:ce|cir|ce(?:lo|la))(?:\\s+(?:el\\s+texto|la\\s+nota|esto|todo))?\\s+al?\\s+(?:${LANGUAGE_NAME})$`),
    rx('^(?:acorta|corrige|mejora|resume|simplifica)\\s+(?:el\\s+texto|la\\s+nota|esto|los\\s+errores|las\\s+faltas)$|^haz(?:lo|la)?\\s+(?:el\\s+texto\\s+)?más\\s+(?:corto|largo|formal|simple|amable)$'),
    rx(`^tradui[st](?:-le|-la)?(?:\\s+(?:le\\s+texte|la\\s+note|ça|tout))?\\s+en\\s+(?:${LANGUAGE_NAME})$`),
    rx('^(?:raccourcis|corrige|améliore|résume|simplifie)\\s+(?:le\\s+texte|la\\s+note|ça|les\\s+fautes)$|^rends(?:-le|-la|\\s+(?:le\\s+texte|la\\s+note))\\s+plus\\s+(?:court|courte|long|longue|formel|formelle|simple)$'),
    rx(`^tradu(?:z|za|ze|zir)(?:\\s+(?:o\\s+texto|a\\s+nota|isto|isso|tudo))?\\s+para\\s+(?:o\\s+)?(?:${LANGUAGE_NAME})$`),
    rx('^(?:encurt[ae]|corrig[ei]|corrija|melhor[ae]|resum[ae]|simplifi(?:ca|que))\\s+(?:o\\s+texto|a\\s+nota|isto|isso|os\\s+erros)$|^(?:deixa|deixe|torna|torne)(?:\\s+(?:o\\s+texto|a\\s+nota))?\\s+mais\\s+(?:curto|curta|longo|formal|simples)$'),
    /^(?:把)?(?:这个|这篇|这段|整个|全部)?(?:笔记|文字|内容|文本|它|这)?(?:都)?(?:翻译|翻譯)(?:成|为|為)(?:英|中|日|德|法|俄|韩|西班牙|葡萄牙|阿拉伯)(?:语|文)$/u,
    /^(?:总结|缩短|精简|润色|改写)(?:一下)?(?:这个|这篇|这段)?(?:笔记|文字|内容|文本)?$|^(?:改正|修改|检查)(?:一下)?错别字$/u,
];

const asksToChange = (said: string, content?: string): boolean => {
    const phrase = said.replace(/[\s.!…。！]+$/u, '').replace(/[\s,]+(?:пожалуйста|please|bitte|por\s+favor|s['’]il\s+te\s+pla[iî]t)$/iu, '');
    return (content === undefined || content.trim().length > 0) && CHANGE_REGEXES.some((regex) => regex.test(phrase));
};

// ─── The list, a reminder, the name: languages the rules do not know ────────

const HAS_CHECKLIST = /(?:^|\n)\s*[-*]\s*\[[ xX]?\]|data-type=["']taskItem/i;

const ADD_REGEXES = [
    rx('^(?:füge?|setze?|schreibe?|packe?|tu|nimm)\\s.{2,80}\\s(?:hinzu|dazu|auf\\s+(?:die|meine|unsere)\\s+(?:\\p{L}+-?)?liste|zur\\s+(?:\\p{L}+-?)?liste(?:\\s+hinzu)?)$'),
    // "Put" is a request only with the list named: "Pon la mesa", "Mets la table" are not.
    rx('^(?:añade|agrega)(?:me)?\\s|^(?:apunta|pon|mete)(?:me)?\\s.+\\sen\\s+(?:la|mi|nuestra)\\s+lista'),
    rx('^(?:ajoute|rajoute)(?:-moi)?\\s|^(?:mets|note)(?:-moi)?\\s.+\\s(?:sur|dans|à)\\s+(?:la|ma|notre)\\s+liste'),
    rx('^(?:adiciona|adicione|acrescenta|acrescente)\\s|^(?:põe|coloca|coloque|bota)\\s.+\\sna\\s+(?:minha\\s+|nossa\\s+)?lista'),
    /^(?:再|还要|還要)?(?:把)?(?:加上|添加|加入|加|买|要买)|(?:加到|加进|加入|添加到)(?:购物|待办)?(?:清单|列表)/u,
    /(?:追加|足して|入れて)(?:して)?(?:ください)?$/u,
    /(?:जोड़ो|जोड़\s*द(?:ो|ीजिए)|जोड़िए|डालो|डाल\s*दो)$/u,
    /^(?:[أا]ضف|[أا]ضيف(?:ي)?|زيد|ضع)\s/u,
];
const REMOVE_REGEXES = [
    rx('^(?:entferne?|lösche?|streiche?|nimm)\\s'),
    rx('^(?:quita|borra|elimina|tacha|saca)\\s'),
    rx('^(?:enlève|supprime|retire|raye|efface)\\s'),
    rx('^(?:remov[ae]|tira|tire|apag(?:a|ue)|risc(?:a|que)|elimin[ae]|exclu[ai])\\s'),
    /^(?:把)?.{0,14}(?:删除|删掉|删了|去掉|划掉|拿掉)|^(?:删除|删掉|去掉|划掉)/u,
    /(?:削除|消して|外して|消去|取り除いて)(?:して)?(?:ください)?$/u,
    /(?:हटाओ|हटा\s*द(?:ो|ीजिए)|हटाइए|निकाल\s*दो)$/u,
    /^(?:[اأ]حذف(?:ي)?|[أا]زل|[اأ]مسح)\s/u,
];
/** "Ich habe Milch gekauft", "Ya compré la leche", "J'ai acheté le pain", "牛奶买了": done by the person, or asked to be marked. */
const DONE_REGEXES = [
    rx('^(?:ich\\s+habe|wir\\s+haben|hab|habe)\\s.*\\s(?:gekauft|geholt|besorgt|erledigt|bezahlt|angerufen|gemacht)$|\\s(?:ist|sind)\\s+(?:gekauft|besorgt|erledigt|bezahlt)$|^\\p{L}+(?:\\s\\p{L}+)?\\s+(?:gekauft|besorgt|erledigt|abhaken)$|^hake?\\s.*\\sab$|^markiere?\\s'),
    rx('^(?:ya\\s+)?(?:compré|compramos|pagué|llamé|hice|(?:he|hemos)\\s+(?:comprado|pagado|llamado|hecho)|tengo(?=\\s+(?:el|la|los|las)\\s))\\s|\\s(?:está|están)\\s+(?:comprad|pagad|hech)[oa]s?$|^marca\\s'),
    rx('^(?:j[\'’]ai|nous\\s+avons|on\\s+a)\\s+(?:déjà\\s+)?(?:acheté|payé|appelé|terminé|fait|pris(?=\\s+(?:le|la|les|du|de)\\s))\\s|\\s(?:est|sont)\\s+(?:acheté|payé|fait)e?s?$|^coche\\s'),
    rx('^(?:já\\s+)?(?:comprei|compramos|paguei|liguei|fiz|peguei)\\s|\\s(?:está|estão)\\s+(?:comprad|pag|feit)[oa]s?$|^(?:marca|marque)\\s'),
    /买了|买好|买到|做完|完成|搞定|付了|打了|勾选|打勾|划勾/u,
    /買った|買いました|終わった|終わりました|済んだ|済み|完了|払った|払いました|電話した|チェック/u,
    /ख़?रीद\s*लि(?:या|ए|यी)|ख़?रीदा|हो\s*गया|कर\s*(?:लिया|दिया)/u,
    /(?:اشتريت|اشترينا|أنجزت|انتهيت|دفعت|اتصلت|تم)(?![\p{L}])/u,
];
const NOT_DONE_REGEX = rx(`${START}(?:nicht|kein(?:e|en)?|noch|no|not|ne|pas|n[’']\\p{L}+|não|nao|nunca|jamais|nie)${END}|没|沒|不|未|ない|ません|नहीं|لم|لا(?![\\p{L}])|ما(?![\\p{L}])|[?？؟]`);
const REMIND_REGEXES = [
    rx(`${START}(?:erinner(?:e|n\\s+sie)?\\s+(?:mich|uns)|lass\\s+mich\\s+nicht\\s+vergessen)${END}`),
    rx(`${START}(?:recuérda(?:me|nos)|acuérdame|recorda(?:me|rme)|no\\s+me\\s+dejes\\s+olvidar|(?:pon|crea)(?:me)?\\s+un\\s+recordatorio)${END}`),
    rx(`${START}(?:rappelle(?:z)?[\\s-](?:moi|nous)|fais[\\s-]moi\\s+penser|mets(?:-moi)?\\s+un\\s+rappel)${END}`),
    rx(`${START}(?:(?:me|nos)\\s+lembr[ae]\\s+(?:de|que|amanhã|hoje|às|em|na|no|daqui|depois|\\d)|lembr[ae][\\s-](?:me|nos)|cri[ae]\\s+um\\s+lembrete)${END}`),
    /提醒(?:我|一下)/u,
    /(?:リマインド(?:して)?|思い出させて|忘れないように(?:教えて|知らせて|言って))(?:ください|くれる|ね)?$/u,
    /याद\s+दिला(?:ना|ओ|इए|\s*द(?:ो|ेना|ीजिए))$/u,
    /(?:^|\s)(?:ذك[ّ]?رني|ذكريني|فكرني)\s+(?:[أا]ن|ب|في|بعد|غد|بكرة|اليوم|الساعة|يوم|كل|مساء|صباح)/u,
];
/** Before "remind me" stands only a time: "Ich erinnere mich", "Isso me lembra", "他提醒我" tell of something. */
const TIME_WORD_REGEX = rx('^(?:\\d+(?:[:.]\\d+)?|h|uhr|horas?|heures?|um|am|an|in|im|heute|morgen|übermorgen|früh|abend|nachmittag|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|minuten?|stunden?|einer?'
    + '|el|la|las|los|a|al|en|de|por|hoy|mañana|pasado|tarde|noche|lunes|martes|miércoles|jueves|viernes|sábado|domingo|minut[oe]s?'
    + '|le|à|ce|dans|demain|après|après-demain|matin|soir|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|aujourd|hui'
    + '|o|às|na|no|hoje|amanhã|depois|manhã|noite|segunda|terça|quarta|quinta|sexta|feira|daqui'
    + '|غدا|غدًا|اليوم|الساعة|بعد|في|يوم|صباحا|مساء|بكرة)$');
const TIME_ONLY_CJK_REGEX = /^[今明后後天日早上中下午晚点點分半周星期礼拜月号小时時钟鐘刻两一二三四五六七八九十\d:：\s，,的在过再请請到候记得]*$/u;
const asksToRemind = (plain: string): boolean => REMIND_REGEXES.some((regex) => {
    const match = regex.exec(plain);
    if (!match) return false;
    // Japanese and Hindi ask at the end; their patterns hold the asking form itself.
    if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Devanagari}]/u.test(match[0])) return true;
    const before = plain.slice(0, match.index).trim();
    return TIME_ONLY_CJK_REGEX.test(before) || (before.match(/[\p{L}\p{M}\p{N}:.-]+/gu) ?? []).every((word) => TIME_WORD_REGEX.test(word));
});
const RENAME_REGEXES = [
    rx('^(?:benenne?\\s+(?:die|diese)\\s+notiz\\s.+\\sum|nenne?\\s+(?:die|diese)\\s+notiz)'),
    rx('^(?:renombra|cambia\\s+(?:el\\s+)?(?:título|nombre)|llama\\s+a\\s+(?:la|esta)\\s+nota)\\s'),
    rx('^(?:renomme|change\\s+le\\s+(?:titre|nom)|appelle\\s+(?:la|cette)\\s+note)\\s'),
    rx('^(?:renomei[ae]|mud[ae]\\s+o\\s+(?:título|nome)|cham[ae]\\s+(?:a|esta)\\s+nota)\\s'),
    /^(?:把)?(?:这个|这篇)?(?:笔记|标题)(?:重命名|改名|命名|改成|改为|叫)|^重命名/u,
    /(?:名前|タイトル)を.+(?:変えて|変更して)/u,
    /(?:नाम|शीर्षक)\s.+(?:बदल|रख)/u,
    /^(?:غي[ّ]?ر\s+(?:اسم|عنوان)|سم[ّ]?\s+)/u,
];
const LIST_REGEXES = [
    rx('^(?:mach(?:e)?|erstelle?|schreibe?)\\s+(?:mir\\s+|uns\\s+)?(?:eine?\\s+)?(?:\\p{L}+-?)?liste'),
    rx('^(?:haz(?:me)?|crea|prepara)\\s+una\\s+(?:lista|checklist)'),
    rx('^(?:fais(?:-moi)?|crée|prépare)\\s+une\\s+(?:liste|checklist)'),
    rx('^(?:faz|faça|cria|crie|prepara|prepare)\\s+(?:para\\s+mim\\s+)?uma\\s+(?:lista|checklist)'),
    /^(?:购物|采购|待办|买菜)(?:清单|列表|单)|^(?:列|做|写)(?:一)?(?:个|张|份)?(?:购物|待办)?(?:清单|列表)/u,
    /リストを?(?:作って|作成)|^(?:買い物|やること)リスト/u,
    /(?:सूची|लिस्ट)\s*(?:बनाओ|बना\s*द|बनाइए)|^(?:ख़?रीदारी|शॉपिंग)\s*(?:की\s*)?(?:सूची|लिस्ट)/u,
    /^(?:اعمل|أنشئ|انشئ|اكتب)\s+(?:لي\s+)?قائمة|^قائمة\s+(?:التسوق|المشتريات|المهام)/u,
];
const NEGATED_REGEX = rx('^(?:\\p{L}+\\s+)?(?:nicht|kein(?:e|en)?|no|ne|não|nao|nunca|jamais|nie|pas)\\s|^(?:不要|别|別|لا\\s)|(?:मत|ないで)');

/** Whether the phrase names something of the note's checklist; no word boundaries in Chinese and Japanese. */
const mentionsItem = (content: string, said: string): boolean => {
    if (transcriptMentionsChecklistItem(content, said)) return true;
    const text = normalizeChecklistCommandText(said);
    return parseChecklistItemsForCommandFallback(content).some((item) => /[^\x00-ɏЀ-ӿ]/u.test(item.name) && item.name.length >= 2 && text.includes(item.name));
};

/** Somebody's words being told: "Make a list, he said, and lock the door". */
const REPORTED_REGEX = rx('[,.!?»"]\\s*(?:(?:he|she|they|\\p{L}+)\\s+(?:said|says|told|asked)|(?:сказал|говорит|ответил|попросил|крикнул)\\p{L}*|(?:sagte|dijo|disse)|a[-\\s]t[-\\s](?:il|elle)\\s+dit)(?![\\p{L}])|他说|她说');

/**
 * What the words may be asking for; empty for plain dictation, which never reaches
 * the model. Without the note (`content` undefined) whatever might apply counts.
 */
export const requestActions = (transcript: string, content?: string): RequestAction[] => {
    const text = (transcript || '').replace(/\s+/g, ' ').trim();
    const count = wordCount(text);
    if (count < 2 || count > MAX_WORDS || REPORTED_REGEX.test(text)) return [];
    const said = opened(text) || text;
    const plain = said.replace(/[\s.!…。！]+$/u, '');
    const actions = new Set<RequestAction>();
    if (asksToChange(said, content)) return ['change'];
    if (asksToWrite(said)) actions.add('write');
    if (deviceCommandGate(text, content) === 'ok') {
        if (!KNOWN_TEXT_REGEX.test(said)) ['checklist', 'list'].forEach((action) => actions.add(action as RequestAction));
        actions.add('rename');
        if (content === undefined || HAS_CHECKLIST.test(content)) ['add', 'remove'].forEach((action) => actions.add(action as RequestAction));
    }
    const any = (list: RegExp[]): boolean => list.some((regex) => regex.test(plain));
    if (!NEGATED_REGEX.test(plain)) {
        const list = content === undefined || HAS_CHECKLIST.test(content);
        if (list && any(ADD_REGEXES)) actions.add('add');
        if (list && any(REMOVE_REGEXES) && (content === undefined || mentionsItem(content, said))) actions.add('remove');
        if (list && any(DONE_REGEXES) && !NOT_DONE_REGEX.test(plain) && (content === undefined ? count <= 12 : mentionsItem(content, said))) actions.add('tick');
        if (asksToRemind(plain)) actions.add('remind');
        if (any(RENAME_REGEXES) && (content === undefined || content.trim())) actions.add('rename');
        if (any(LIST_REGEXES)) actions.add('checklist');
    }
    return [...actions];
};

export const isSpokenRequestCandidate = (transcript: string, content?: string): boolean => requestActions(transcript, content).length > 0;

// ─── What the model is asked ────────────────────────────────────────────────

const MEANING: Record<Exclude<RequestAction, 'dictation'>, string> = {
    write: '"write": they ask you for a text or an answer: a letter, a greeting, a poem, a plan, ideas, a recipe ("give me a pancake recipe"), an explanation, a translation of the words they give, a list of things they did not name.',
    change: '"change": they ask to rework the text of the open note: translate it, shorten it, correct it, rewrite it.',
    checklist: '"checklist": they ask to make a to-do or shopping list, and name its items or mean the text of the note.',
    list: '"list": they ask to make a plain list (not to-do) and name its points or mean the text of the note.',
    add: '"add": they ask to put things on the note\'s list.',
    remove: '"remove": they ask to take items off the note\'s list.',
    tick: '"tick": they say they have done or bought items of the note\'s list themselves, or ask to mark them done.',
    remind: '"remind": they ask the app to remind them of something.',
    rename: '"rename": they ask to give the note a new name.',
};

export const requestSchema = (actions: RequestAction[]): object => ({
    type: 'object',
    properties: {
        action: { type: 'string', enum: ['dictation', ...actions] },
        items: { type: 'array', maxItems: 30, items: { type: 'string' } },
        when: { type: 'string' },
        title: { type: 'string' },
    },
    required: ['action', 'items', 'when', 'title'],
});

/** Only the actions the words allow are described: a short question is answered sooner. */
export const requestPrompt = (transcript: string, content: string, actions: RequestAction[]): string => {
    const named = actions.some((action) => ['checklist', 'list', 'add'].includes(action));
    const existing = actions.some((action) => ['remove', 'tick'].includes(action));
    const noteMatters = existing || actions.some((action) => ['checklist', 'list', 'add', 'rename'].includes(action));
    return [
        'A voice note app heard the words below. Decide what the person wants and answer in JSON.',
        '',
        'action:',
        '- "dictation": the words are text for the note: a thought, a story, a message to somebody, a task of their own, advice, a step while cooking. When unsure, "dictation".',
        ...actions.map((action) => (action === 'dictation' ? '' : `- ${MEANING[action]}`)).filter(Boolean),
        '',
        'items:',
        ...(named ? ['- checklist, list, add: each thing they named, once, copied from the words, never translated, with its amount. If they mean the note\'s text, its things. Never invent any.'] : []),
        ...(existing ? ['- remove, tick: the items exactly as they are written in the note.'] : []),
        ...(actions.includes('remind') ? ['- remind: one item, what to do, in their language, without the time.'] : []),
        '- otherwise [].',
        actions.includes('remind')
            ? 'when: for "remind" the day and time they said, translated into English, like "tomorrow at 9:00", "in 20 minutes", "Friday at 15:00", "December 5"; "" if they said none.'
            : 'when: "".',
        `title: ${actions.includes('rename') ? 'for "rename" the exact new name; otherwise ' : ''}a title for the note, 2 to 5 words, in its language, never the request itself.`,
        ...(noteMatters && content.trim() ? ['', '<note>', content.slice(0, 2000), '</note>'] : []),
        '',
        '<words>',
        transcript,
        '</words>',
    ].join('\n');
};

// ─── What its answer is worth ───────────────────────────────────────────────

const tokens = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Small models sometimes invent items: at least half of an item's words were said (or stand in the note). */
const isGrounded = (item: string, source: string, share = 0.5): boolean => {
    if (NO_SPACES.test(item)) {
        const chars = Array.from(item).filter((char) => /[\p{L}\p{N}]/u.test(char));
        return chars.length > 0 && chars.filter((char) => source.includes(char)).length / chars.length >= 0.7;
    }
    const known = tokens(source);
    const words = tokens(item);
    if (words.length === 0) return false;
    // "hafer" from "Hafermilch", "квашеную" for "квашеной": the same start is the same word.
    const found = words.filter((word) => known.some((other) => other === word || (word.length >= 5 && other.slice(0, word.length - 2) === word.slice(0, -2)))).length;
    return found / words.length >= share;
};

const NOT_ITEMS_REGEX = rx('^(?:\\p{L}*(?:list|liste|listes|lista|listas|список|списка|списке|списку)|einkaufs\\p{L}*|compras?|courses|покупок|покупкам|also|please|too|more|some|тоже|также|ещё|еще|пожалуйста|туда|сюда|noch|auch|bitte|dazu|hinzu|auf|die|también|favor|más|aussi|plus|encore|notre|minha|nossa|também|mais|the|that|with|para|unos|unas|sobre|dans|from|von|vom|der|dem|raus|heraus|weg|para|из|quitar|सूची|लिस्ट|जोड़\\p{L}*\\p{M}*|डाल\\p{L}*\\p{M}*|القائمة|قائمة|إلى|الى)$');
/**
 * Whether the items are all that was said after "add" or "remove": "Add salt and cook for two minutes"
 * goes on to something else, so it is a recipe and not a request.
 */
const nothingElseSaid = (items: string[], plain: string): boolean => {
    if (NO_SPACES.test(plain)) return true;
    const known = tokens(items.join(' '));
    return tokens(plain).slice(1).every((word) => word.length <= 3 || NOT_ITEMS_REGEX.test(word) || word === 'eine'
        || known.some((other) => other === word || (word.length >= 4 && other.slice(0, word.length - 2) === word.slice(0, -2))));
};

const DONE_WORD_REGEX = rx('^(?:habe|haben|sind|schon|bereits|gerade|eben|gekauft|geholt|besorgt|erledigt|bezahlt|angerufen|gemacht|abhaken|hake|markiere?|compré|compramos|comprad[oa]s?|pagué|pagad[oa]s?|llamé|llamado|hice|hech[oa]s?|hemos|tengo|está|están|marca|como|acheté\\p{L}*|payé\\p{L}*|appelé\\p{L}*|terminé\\p{L}*|fait\\p{L}*|pris|déjà|nous|avons|sont|coche|comme|comprei|paguei|pag[oa]s?|liguei|peguei|feit[oa]s?|estão|marque|hoje|heute|aujourd|liste?)$');
/** The same for what is done: "J'ai pris un café avec Paul" is a day told, not a tick. */
const nothingElseDone = (names: string[], plain: string): boolean => {
    if (/[\p{Script=Han}\p{Script=Hiragana}]/u.test(plain)) return Array.from(plain.replace(/[\s\p{P}]/gu, '')).length <= names.join('').length + 8;
    return nothingElseSaid(names, tokens(plain).filter((word, index) => index === 0 || !DONE_WORD_REGEX.test(word)).join(' ')) || /[\p{Script=Arabic}\p{Script=Devanagari}]/u.test(plain) && tokens(plain).length <= tokens(names.join(' ')).length + 4;
};

const cleanItems = (value: unknown): string[] => (Array.isArray(value) ? value : [])
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.replace(/^\s*(?:[-*•]\s*)?(?:\[[ xX]?\]\s*)?/, '').replace(/[\s,;.。]+$/u, '').trim())
    .filter((item, index, all) => item.length > 0 && item.length <= 200 && all.findIndex((other) => other.toLowerCase() === item.toLowerCase()) === index);

/** Days as said in the languages the rules do not know, to check the model's English against. */
const DAY_CHECKS: [string, RegExp][] = [
    ['day after tomorrow', /übermorgen|pasado\s+mañana|après-demain|depois\s+de\s+amanhã|后天|後天|明後日|परसों|بعد\s+(?:غد|بكرة)/iu],
    ['tomorrow', /(?<!heute\s)(?<!\p{L})morgen(?!\p{L})|(?<!(?:la|esta|pasado|cada)\s)(?<!\p{L})mañana(?!\p{L})|(?<!après-)(?<!\p{L})demain|(?<!depois\sde\s)amanhã|明天|明日|(?<!\p{L})कल(?!\p{L})|(?<!بعد\s)(?:غد[اًا]?|بكرة)(?!\p{L})/iu],
    ['monday', /montag|lunes|lundi|segunda|(?:周|星期|礼拜)一|月曜|सोमवार|الاثنين|الإثنين/iu],
    ['tuesday', /dienstag|martes|mardi|terça|(?:周|星期|礼拜)二|火曜|मंगलवार|الثلاثاء/iu],
    ['wednesday', /mittwoch|miércoles|mercredi|quarta|(?:周|星期|礼拜)三|水曜|बुधवार|الأربعاء|الاربعاء/iu],
    ['thursday', /donnerstag|jueves|jeudi|quinta|(?:周|星期|礼拜)四|木曜|गुरुवार|الخميس/iu],
    ['friday', /freitag|viernes|vendredi|sexta|(?:周|星期|礼拜)五|金曜|शुक्रवार|الجمعة/iu],
    ['saturday', /samstag|sonnabend|sábado|samedi|(?:周|星期|礼拜)六|土曜|शनिवार|السبت/iu],
    ['sunday', /sonntag|domingo|dimanche|(?:周|星期|礼拜)[日天]|日曜|रविवार|इतवार|الأحد/iu],
];

/** An hour or a part of the day said in words; without one (and without digits) the model's hour is made up. */
const HOUR_WORD_REGEX = /(?<!\p{L})(?:eins?|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn|elf|zwölf|halb|viertel|mittags?|abends?|nachmittags?|früh|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|media|mediodía|tarde|noche|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze|demie?|midi|soir|matin|uma|duas|três|quatro|sete|oito|nove|dez|doze|meia|meio-dia|noite|manhã|एक|दो|तीन|चार|पाँच|पांच|छह|सात|आठ|नौ|दस|ग्यारह|बारह|बजे|शाम|सुबह|الساعة|مساء|صباحا|الظهر)(?!\p{L})|[一二两三四五六七八九十]\s*[点點時]|[早晚]上|上午|下午|中午|朝|夕方|夜|午[前後]/iu;

/** The model left the time in the person's language: "morgen um 9:00", "غداً في 9:00 ص". A day and an hour only; '' for the rest. */
const inEnglish = (when: string): string => {
    const day = DAY_CHECKS.find(([, regex]) => regex.test(when))?.[0] ?? '';
    const hours = when.match(/\d{1,2}(?:[:.]\d{2})?/g) ?? [];
    if (!day || hours.length > 1) return '';
    const half = /(?<!\p{L})(?:ص|صباح\S*)(?!\p{L})|früh|上午|早上|午前/iu.test(when) ? ' am' : /(?<!\p{L})(?:م|مساء\S*)(?!\p{L})|abends?|下午|晚上|午後/iu.test(when) ? ' pm' : '';
    return hours[0] ? `${day} at ${hours[0].replace('.', ':')}${half}` : day;
};

/** The moment in the model's English; null when it does not match what was said or makes no sense. */
const readWhen = (when: string, transcript: string, now: Date): SpokenReminder | null => {
    const said = (/[^\x00-\x7F]/.test(when) || !readSpokenMoment(when, now) ? inEnglish(when) || when : when).trim().toLowerCase().replace(/[.!]+$/, '').replace(/(\d)\s*(am|pm)$/i, '$1 $2');
    if (!said || !/[^\x00-\x7F]/.test(transcript) && /\p{Script=Cyrillic}/u.test(said)) return null;
    const rulesLanguage = /\p{Script=Cyrillic}/u.test(transcript) || /(?<!\p{L})(?:remind|tomorrow|today|at)(?!\p{L})/iu.test(transcript);
    if (!rulesLanguage) {
        for (const [day, regex] of DAY_CHECKS) {
            const english = day === 'tomorrow' ? /(?<!after )tomorrow/.test(said) : said.includes(day);
            if (regex.test(transcript) !== english) return null;
        }
    }
    // Digits that were said are the only ones there can be ("a las 9" → 9:00 or 21:00).
    const heard = (transcript.match(/\d+/g) ?? []).map(Number);
    const read = (said.match(/\d+/g) ?? []).map(Number).filter((value) => value !== 0);
    if (heard.length > 0 && !read.every((value) => heard.some((other) => other === value || other + 12 === value || other === value + 12 || value === 30 || value === 15 || value === 45))) return null;
    const moment = readSpokenMoment(/^\d/.test(said) ? `at ${said}` : said, now);
    const hourSaid = rulesLanguage || heard.length > 0 || HOUR_WORD_REGEX.test(transcript);
    return moment ? { task: '', date: moment.date, time: hourSaid ? moment.time : null } : null;
};

export type SpokenRequest =
    /** Not a request; `title`: a name for an untitled note, may be ''. */
    | { kind: 'dictation'; title: string }
    /** Text is to be generated: something new, or the note reworked. */
    | { kind: 'write' | 'change'; title: string }
    /** The note's list or name changes as the rules would change it on hearing `phrase`. */
    | { kind: 'edit'; phrase: string; ticked: boolean }
    | { kind: 'rename'; name: string }
    /** A list of things named in the words, or taken from the note (`fromNote`). */
    | { kind: 'list'; todo: boolean; items: string[]; fromNote: boolean; title: string }
    | { kind: 'remind'; reminder: SpokenReminder };

const trimQuotes = (value: string): string => value.replace(/^[\s"'«“„「]+|[\s"'»”“」.。]+$/gu, '');

/** The note's items the model named, in the note's own words. */
const itemsInNote = (items: string[], content: string): string[] => {
    const all = parseChecklistItemsForCommandFallback(content);
    return items
        .map((item) => normalizeChecklistCommandText(item))
        .map((wanted) => all.find((item) => item.text === wanted || item.name === wanted)?.name ?? '')
        .filter(Boolean);
};

/**
 * What to do, from the model's answer (its JSON as text). Anything the words, the note or
 * the rules' own code do not confirm is dictation: the words then stay as said.
 */
export const readRequestAnswer = (
    raw: string,
    transcript: string,
    content: string,
    actions: RequestAction[],
    saidAt: Date,
): SpokenRequest => {
    let data: { action?: unknown; items?: unknown; when?: unknown; title?: unknown };
    try {
        data = JSON.parse(raw);
    } catch {
        return { kind: 'dictation', title: '' };
    }
    const said = typeof data.title === 'string' ? trimQuotes(data.title) : '';
    const title = said.length <= 60 ? said : '';
    const nothing: SpokenRequest = { kind: 'dictation', title };
    const action = actions.find((item) => item === data.action);
    const items = cleanItems(data.items);
    if (action === 'write' || action === 'change') return { kind: action, title };
    if (action === 'rename') return said && said.length <= 80 && isGrounded(said, transcript) ? { kind: 'rename', name: capitalizeItem(said) } : nothing;
    if (action === 'checklist' || action === 'list') {
        const named = items.filter((item) => isGrounded(item, transcript));
        const kept = named.length > 0 ? named : items.filter((item) => isGrounded(item, content));
        // One thing is hardly a list: "Make a list of everyone and lock the door".
        if (named.length === 1 && !/[:：]/.test(transcript)) return actions.includes('write') ? { kind: 'write', title } : nothing;
        if (kept.length > 0) return { kind: 'list', todo: action === 'checklist', items: kept, fromNote: named.length === 0, title };
        // "Составь список вещей на море": nothing named, so it is to be thought up.
        return actions.includes('write') ? { kind: 'write', title } : nothing;
    }
    if (action === 'add') {
        const named = items.filter((item) => isGrounded(item, transcript));
        if (!nothingElseSaid(named, opened(transcript.trim()))) return nothing;
        const phrase = `Add ${named.join(', ')} to the list`;
        return applyInstantChange(content, phrase) === null ? nothing : { kind: 'edit', phrase, ticked: false };
    }
    if (action === 'remove' || action === 'tick') {
        // The model saw what was done and named nothing: the item said in so many words.
        const heard = tokens(transcript);
        const wanted = items.length > 0 ? items : parseChecklistItemsForCommandFallback(content).map((item) => item.name)
            .filter((name) => tokens(name).length > 0 && tokens(name).every((word) => heard.includes(word)));
        const names = itemsInNote(wanted, content);
        if (names.length === 0 || names.length < wanted.length) return nothing;
        const plain = opened(transcript.trim());
        if (action === 'remove' ? !nothingElseSaid(names, plain) : !nothingElseDone(names, plain)) return nothing;
        const phrase = action === 'remove' ? `Remove ${names.join(' and ')}` : `Mark ${names.join(' and ')} as done`;
        return applyInstantChange(content, phrase) === null ? nothing : { kind: 'edit', phrase, ticked: action === 'tick' };
    }
    if (action === 'remind') {
        // "To the dentist" comes back as "go to the dentist": asked for in so many words, a third is enough.
        const task = items.length === 1 && isGrounded(items[0], transcript, 0.3) ? items[0] : '';
        if (!task) return nothing;
        const when = typeof data.when === 'string' ? data.when.trim() : '';
        const moment = when ? readWhen(when, transcript, saidAt) : { date: null, time: null };
        return moment ? { kind: 'remind', reminder: { task: capitalizeItem(task), date: moment.date, time: moment.time } } : nothing;
    }
    return nothing;
};

// ─── Writing ────────────────────────────────────────────────────────────────

export const WRITER_SYSTEM_PROMPT = [
    'You write texts for the user\'s private notes, asked for by voice.',
    'Return only the finished text: no introduction, no comments, no alternatives, no closing offer, no code block.',
    'Write in the language of the request unless it names another one. Plain, warm, natural words; short unless asked for more.',
    'Never invent names, dates, sums or facts about the user; leave them out. No placeholders in brackets such as "[name]": greet without a name, end without a signature.',
    'A list of things to take, buy or do: one per line as "- [ ] item", nothing else.',
].join(' ');

/** Longest note the phone model reworks whole: with its rewrite it must fit the 4096-token context. */
export const LONGEST_NOTE_TO_CHANGE = 3500;

export const writePrompt = (transcript: string, content: string): string => (content.trim()
    ? `${transcript}\n\nThe note it is said in, for reference only (do not repeat it):\n<note>\n${content.slice(0, 1500)}\n</note>`
    : transcript);

export const changePrompt = (transcript: string, content: string): string =>
    `${transcript}\n\nApply this to the note below and return the whole resulting text. Keep its lists and line breaks.\n<note>\n${content}\n</note>`;

/** The generated text without what small models put around it; '' when nothing of use is left. */
export const tidyWritten = (text: string): string => text
    .replace(/^```[a-z]*\s*\n?|\n?```\s*$/gi, '')
    .replace(/<\/?note>/gi, '')
    // "Hi [Boss's Name]," is "Hi,": a blank to fill in is not a finished text.
    .replace(/[ \t]*[–—-]?[ \t]*\[(?=\p{L}{2})[^\][\n]{2,40}\](?!\()/gu, '')
    .replace(/^(?:конечно|вот|sure|certainly|of course|here(?:['’]s| is| are))[^\n]{0,80}[:!]\s*\n+/iu, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
