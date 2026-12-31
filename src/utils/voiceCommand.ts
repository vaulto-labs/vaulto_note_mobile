/**
 * Whether a transcript reads like a request to the app ("Добавь пункт: купить
 * кофе", "make a checklist") rather than note content. The voice agent decides
 * this properly; this guess is only used when the agent could not answer (AI limit,
 * server error), so a request that was not carried out is not pasted into the note
 * as text. It errs towards dictation: only short phrases that open with an
 * instruction verb count. Kept free of app imports so tests can load it.
 */

/** Requests are short; anything longer is dictation. */
const MAX_COMMAND_WORDS = 20;

/** Filler a request may start with ("please add…", "а теперь сделай…", Whisper's "Э-э, сделай…"). */
const LEADING_FILLER = new Set([
    'please', 'ok', 'okay', 'now', 'and', 'then', 'also', 'hey', 'vaulto', 'so',
    'uh', 'um', 'umm', 'uhm', 'er', 'erm', 'hmm', 'mm',
    'пожалуйста', 'а', 'и', 'ну', 'теперь', 'так', 'ещё', 'еще', 'давай', 'слушай', 'окей',
    'э', 'ээ', 'эээ', 'э-э', 'э-э-э', 'эм', 'м', 'мм', 'хм',
    'bitte', 'jetzt', 'und', 'por', 'favor', 'ahora', 'y', 's\'il', 'te', 'plaît', 'maintenant', 'et', 'agora', 'e',
]);

/** Instruction verbs, as said to the app (imperative). Lowercase. */
const COMMAND_VERBS = new Set([
    // English
    'add', 'append', 'insert', 'put', 'make', 'create', 'turn', 'convert', 'format', 'reformat',
    'delete', 'remove', 'erase', 'clear', 'cross', 'check', 'tick', 'uncheck', 'mark',
    'rename', 'title', 'name', 'call', 'rewrite', 'fix', 'correct', 'shorten', 'summarize', 'summarise',
    'translate', 'replace', 'change', 'sort', 'organize', 'organise', 'structure', 'split', 'merge',
    // Russian
    'добавь', 'добавьте', 'допиши', 'впиши', 'вставь', 'запиши', 'сделай', 'сделайте', 'создай', 'составь',
    'преврати', 'оформи', 'отформатируй', 'удали', 'удалите', 'убери', 'сотри', 'очисти', 'вычеркни',
    'отметь', 'отметьте', 'зачеркни', 'сними', 'переименуй', 'назови', 'озаглавь', 'перепиши', 'исправь',
    'сократи', 'перескажи', 'переведи', 'замени', 'поменяй', 'измени', 'отсортируй', 'упорядочи',
    'структурируй', 'раздели', 'объедини', 'поставь',
    // German, Spanish, French, Portuguese (common forms)
    'füge', 'mach', 'mache', 'erstelle', 'lösche', 'entferne', 'markiere', 'benenne', 'übersetze', 'ersetze',
    'añade', 'agrega', 'haz', 'crea', 'borra', 'elimina', 'quita', 'marca', 'renombra', 'traduce', 'reemplaza',
    'ajoute', 'fais', 'crée', 'supprime', 'enlève', 'coche', 'renomme', 'traduis', 'remplace',
    'adiciona', 'acrescenta', 'faz', 'faça', 'cria', 'crie', 'apaga', 'remove', 'marque', 'renomeia', 'traduz', 'substitui',
]);

/**
 * Lowercase, with what Whisper writes in two pieces put back together:
 * "сделай-ка"/"ну-ка" lose the particle, "чек лист" is "чеклист".
 */
const normalizeRequestText = (text: string): string =>
    (text || '')
        .toLowerCase()
        .replace(/(\p{L})-ка(?!\p{L})/gu, '$1')
        .replace(/(^|[^\p{L}])чек[\s,.]+лист/gu, '$1чеклист');

const words = (text: string): string[] =>
    normalizeRequestText(text).match(/[\p{L}\p{N}']+/gu) ?? [];

/**
 * Openings that speak to the app ("please…", "Vaulto, …"): the request after
 * them is read as on its own. Any other filler is a hesitation or a linking
 * word ("So, put the chicken in…", "Э-э, добавь соль по вкусу…", "Так, добавь
 * соль"), which dictated instructions start with as often as requests do.
 */
const ADDRESS_OPENINGS = new Set([
    'please', 'hey', 'vaulto', 'пожалуйста', 'bitte', 'por', 'favor', 's\'il', 'te', 'plaît',
]);

/** Words that name the note itself as what the request is about. */
const NOTE_STEMS = ['note', 'заметк', 'notiz', 'nota'];

/**
 * Whether the request names what in the note it changes: a list, an item, the
 * title, the note ("add milk to the list", "добавь пункт…", "переименуй
 * заметку…"). "Add salt to taste" and "turn left" name nothing of the kind.
 */
const addressesNote = (transcript: string, verb: string, rest: string[]): boolean => {
    if (RENAME_VERBS.has(verb)) return true;
    if (NAMING_VERBS.has(verb) && NOTE_OBJECTS.has(rest[0] ?? '')) return true;
    const tokens = normalizeRequestText(transcript).match(/[\p{L}\p{N}'’-]+/gu) ?? [];
    return hasStem(tokens, TARGET_STEMS) || hasStem(tokens, NOTE_STEMS);
};

export const looksLikeVoiceCommand = (transcript: string): boolean => {
    const all = words(transcript || '');
    if (all.length < 2 || all.length > MAX_COMMAND_WORDS) return false;
    let index = 0;
    let hesitant = false;
    while (index < all.length && index < 3 && LEADING_FILLER.has(all[index])) {
        if (!ADDRESS_OPENINGS.has(all[index])) hesitant = true;
        index += 1;
    }
    const verb = all[index] ?? '';
    if (!COMMAND_VERBS.has(verb)) return false;
    // After a hesitation only a request about the note or its list counts: a
    // dictated instruction must not be taken for one and kept out of the note.
    return !hesitant || addressesNote(transcript, verb, all.slice(index + 1));
};

// ─── What need not wait for the voice agent ─────────────────────────────────

/** Anything in Russian that may ask for something: verbs, "можешь", "короче", what a note is made of. Wide on purpose. */
const RU_REQUEST_HINT = /(?<!\p{L})(?:сдела(?:й|ть)|убер|убра|удал|добав|допи[шс]|впи[шс]|встав|созда|состав|преврат|оформ|\p{L}*формат|сотр|стер|стёр|очист|вычерк|отме[тч]|зачерк|сними|переимен|назов|назва|озаглав|перепи[шс]|исправ|сократ|переска|перев[еоё]д|замен|помен|измен|сортир|отсорт|упоряд|структур|раздел|объедин|поставь|придум|напиш|предлож|подбер|расска|объясн|посчит|подсчит|ответь|покороч|короче|подлин|длинн|можешь|можете|мог(?:ла)?\s+бы|хочу|пожалуйста|замет|спис|пункт|текст|заголов|стих|письм|табли|итог|вывод|тег|напомн|напомин|перенес|отмен|верни|запиши|выдел|разбе[йр]|англ|русск|немец|француз|испан|тон(?:ом|е)?(?!\p{L})|эмодзи|смайл|официальн|подел(?:ись|и)(?!\p{L})|найди|покажи|провер|посмотри|вычит|дополн|продолж|перечисл|сгенер|проанализ|кратк|выкин|выброс|лишн|абзац|предложени|то\s+же\s+самое|vaulto)/iu;
const EN_REQUEST_HINT = /\b(?:add|append|insert|put|make|create|turn|convert|\w*format|delete|remove|erase|clear|cross|check|tick|untick|uncheck|mark|rename|title|name|call|rewrite|rephrase|fix|correct|short\w*|long(?:er)?|summar\w*|translat\w*|replace|change|sort|organi[sz]e|structure|split|merge|write|draft|come up|suggest|give|tell|explain|count|answer|can you|could you|would you|please|want|i'd like|note|list|item|text|poem|email|letter|table|bullet\w*|tags?|remind\w*|move|undo|restore|english|russian|german|french|spanish|formal|casual|tone|emojis?|get rid|drop|find|show|search|share|send|sound|plan|check|proofread|continue|expand|analy[sz]e|draft|sentences?|paragraphs?|version|instead|key points|vaulto)\b/iu;
const ENGLISH_WORD = /\b(?:the|and|is|was|were|with|we|he|she|they|it|that|this|i)\b/iu;
const LONGEST_REQUEST_WORDS = 45;

/**
 * Whether the voice agent should read these words before they go into the note.
 * Dictation said into a note with text used to wait for the server's answer
 * (seconds) only to be put in as it was. What plainly asks for nothing goes in at
 * once; any doubt still goes to the agent: a request taken for text would sit in
 * the note undone. A note with a checklist always asks ("the milk is sorted").
 */
export const mayBeRequest = (transcript: string, currentContent: string): boolean => {
    const said = (transcript || '').trim();
    const count = words(said).length;
    if (count === 0) return false;
    if (/data-type=["']taskItem|(?:^|\n)\s*[-*]\s*\[[ xX]?\]/i.test(currentContent)) return true;
    if (looksLikeVoiceCommand(said)) return true;
    // A remark this short ("вот это жирным") leans on what is already there.
    if (count <= 3) return true;
    if (count > LONGEST_REQUEST_WORDS) {
        // A long one says what it wants at its start or its end.
        const all = said.split(/\s+/);
        return mayBeRequest(all.slice(0, 12).join(' '), '') || mayBeRequest(all.slice(-12).join(' '), '');
    }
    if (/\p{Script=Cyrillic}/u.test(said)) return RU_REQUEST_HINT.test(said) || EN_REQUEST_HINT.test(said) || /[іїєґўқғңәөүұһ]/iu.test(said);
    if (ENGLISH_WORD.test(said) && !/[^\x00-\x7F‘’“”–—…]/u.test(said)) return EN_REQUEST_HINT.test(said);
    // Other languages: no word lists, so the agent decides.
    return true;
};

// ─── On-device request gate ──────────────────────────────────────────────────
// The phone's small model only handles short requests (checklist, list, rename).
// It must never fire on plain dictation or on a negated request, so a phrase
// reaches it only when it plainly asks for one of those. Precision over recall:
// a request missed here is inserted as text and can be repeated; a dictation
// mistaken for a request would change the note.

/** The on-device agent looks at 2-40 words; longer is always dictation. */
export const DEVICE_COMMAND_MIN_WORDS = 2;
export const DEVICE_COMMAND_MAX_WORDS = 40;

/** Polite openings before the verb ("can you make…", "можешь сделать…"). */
const POLITE_OPENING = new Set([
    'can', 'could', 'would', 'will', 'you', 'pls', 'kindly',
    'можешь', 'можете', 'можно', 'мне', 'нам', 'быстро', 'ты', 'вы',
    'kannst', 'du', 'puedes', 'peux', 'tu', 'podes', 'pode', 'você',
]);

/** A negation before the request turns it into content ("не делай список", "don't rename it"). */
const NEGATIONS = new Set([
    'не', 'ни', 'нет', 'нельзя', 'никогда', 'незачем',
    'not', "don't", 'dont', "doesn't", "shouldn't", "won't", "can't", 'never', 'no', 'nothing',
    'nicht', 'kein', 'keine', 'nie', 'nunca', 'jamais', 'pas', 'ne', "n'", 'não', 'nao',
]);

/** Verbs that only ever rename ("переименуй в Отпуск", "rename to Budget"). */
const RENAME_VERBS = new Set([
    'rename', 'переименуй', 'переименовать', 'озаглавь', 'озаглавить', 'benenne', 'renombra', 'renomme', 'renomeia',
]);

/**
 * Verbs that rename only when the note is named as the object: "назови заметку
 * Отпуск", "name it Budget"; "назови три причины" is dictation.
 */
const NAMING_VERBS = new Set(['name', 'title', 'назови', 'назвать']);
const NOTE_OBJECTS = new Set(['note', 'it', 'this', 'заметку', 'запись', 'её', 'ее', 'это']);

/**
 * Verbs for what the phone's agent can do: make a list or checklist, add to
 * one, name the note. Ticking items off is handled by the editor itself, so
 * "check"/"mark" never reach the model ("Mark called…" is dictation).
 */
const DEVICE_VERBS = new Set([
    'make', 'create', 'turn', 'convert', 'format', 'reformat', 'organize', 'organise', 'structure', 'sort',
    'add', 'append', 'insert', 'put', 'rename', 'name', 'title',
    'сделай', 'сделайте', 'создай', 'составь', 'преврати', 'оформи', 'отформатируй', 'структурируй',
    'упорядочи', 'отсортируй', 'добавь', 'добавьте', 'допиши', 'впиши', 'вставь', 'переименуй', 'назови', 'озаглавь',
    'mach', 'mache', 'erstelle', 'füge', 'benenne', 'haz', 'crea', 'añade', 'agrega', 'renombra',
    'fais', 'crée', 'ajoute', 'renomme', 'faz', 'faça', 'cria', 'crie', 'adiciona', 'acrescenta', 'renomeia',
]);

/**
 * Russian asks politely with an infinitive ("можешь сделать список"); on its
 * own an infinitive is a to-do line ("Составить список вещей"), so it counts
 * only after "можешь/можете/можно" in the opening.
 */
const POLITE_INFINITIVES = new Set([
    'сделать', 'создать', 'составить', 'превратить', 'оформить', 'добавить', 'дописать', 'вписать',
    'вставить', 'переименовать', 'назвать', 'озаглавить', 'структурировать', 'упорядочить', 'отсортировать',
]);
const POLITE_MODALS = new Set(['можешь', 'можете', 'можно']);

/** Set phrases that open with a request verb but are not requests ("make sure", "сделай так, чтобы"). */
const NOT_A_REQUEST_AFTER: Record<string, ReadonlySet<string>> = {
    make: new Set(['sure', 'certain', 'time', 'up', 'sense', 'money', 'friends']),
    turn: new Set(['left', 'right', 'off', 'on', 'around', 'back', 'down', 'up']),
    put: new Set(['on', 'off', 'away', 'up', 'down']),
    сделай: new Set(['так', 'вид']),
    сделайте: new Set(['так', 'вид']),
};

/** Verbs that add to an existing list ("добавь молоко" in a shopping list). */
const ADD_VERBS = new Set([
    'add', 'append', 'insert', 'put', 'добавь', 'добавьте', 'допиши', 'впиши', 'вставь',
    'добавить', 'дописать', 'вписать', 'вставить',
    'füge', 'añade', 'agrega', 'ajoute', 'adiciona', 'acrescenta',
]);

/** Words after the verb that make it about a list or the note's name. */
const TARGET_STEMS = [
    'checklist', 'check-list', 'list', 'todo', 'to-do', 'task', 'item', 'bullet',
    'чек-лист', 'чеклист', 'список', 'списк', 'пункт', 'задач', 'перечень',
    'liste', 'aufgabe', 'punkt', 'lista', 'tarea', 'tâche', 'tarefa',
    'title', 'heading', 'заголов', 'назван',
    'titel', 'título', 'titulo', 'titre',
];

const NOTE_HAS_LIST = /(^|\n)\s*(?:[-*•]|\d+[.)])\s+\S|\[[ xX]\]|data-type="taskItem"|<li[\s>]/;

export type DeviceCommandGate =
    | 'ok'
    | 'length'
    | 'no_request'
    | 'negated'
    | 'no_target';

/**
 * Whether a transcript may go to the on-device agent at all. Without the note
 * (only the words are known yet) an add-request counts as a candidate; with the
 * note it needs a list there to add to.
 */
export const deviceCommandGate = (transcript: string, currentContent?: string): DeviceCommandGate => {
    const all = normalizeRequestText(transcript).match(/[\p{L}\p{N}'’-]+/gu)?.map((w) => w.replace(/’/g, "'")) ?? [];
    if (all.length < DEVICE_COMMAND_MIN_WORDS || all.length > DEVICE_COMMAND_MAX_WORDS) return 'length';
    let index = 0;
    // The request opens the phrase: a few filler or polite words at most.
    while (index < all.length && index < 4 && (LEADING_FILLER.has(all[index]) || POLITE_OPENING.has(all[index]))) {
        index += 1;
    }
    const verb = all[index] ?? '';
    if (NEGATIONS.has(verb) || NEGATIONS.has(all[index + 1] ?? '')) return 'negated';
    if (all.slice(0, index).some((w) => NEGATIONS.has(w))) return 'negated';
    // "можешь сделать", also with "пожалуйста" in between ("можешь, пожалуйста, сделать").
    const politeInfinitive = POLITE_INFINITIVES.has(verb) && all.slice(0, index).some((w) => POLITE_MODALS.has(w));
    if (!DEVICE_VERBS.has(verb) && !politeInfinitive) return 'no_request';
    const rest = all.slice(index + 1);
    if (NOT_A_REQUEST_AFTER[verb]?.has(rest[0] ?? '')) return 'no_request';
    if (RENAME_VERBS.has(verb)) return 'ok';
    if (NAMING_VERBS.has(verb)) {
        const object = rest[0] === 'the' || (rest[0] === 'this' && rest[1] === 'note') ? rest[1] : rest[0];
        return NOTE_OBJECTS.has(object ?? '') && rest.length >= 2 ? 'ok' : 'no_target';
    }
    if (hasStem(rest, TARGET_STEMS)) return 'ok';
    if (ADD_VERBS.has(verb) && (currentContent === undefined || NOTE_HAS_LIST.test(currentContent))) return 'ok';
    return 'no_target';
};

export const isDeviceCommandCandidate = (transcript: string, currentContent?: string): boolean =>
    deviceCommandGate(transcript, currentContent) === 'ok';

/**
 * Whether to tell someone without voice AI (a guest with no on-device model
 * ready) that what they just dictated reads like a request the AI could carry
 * out. Their words still go into the note as text; this only decides the one
 * calm hint per session.
 */
export const shouldHintAiForRequest = (options: {
    transcript: string;
    signedIn: boolean;
    /** A voice agent (cloud or on-device) handled this recording. */
    agentAvailable: boolean;
    alreadyHinted: boolean;
}): boolean =>
    !options.signedIn
    && !options.agentAvailable
    && !options.alreadyHinted
    && looksLikeVoiceCommand(options.transcript);

export type VoiceRequestKind = 'checklist' | 'title' | 'edit';

/** Words that make a request about the note's title (stems, lowercase). */
const TITLE_STEMS = [
    'title', 'rename', 'name', 'heading',
    'заголов', 'назов', 'назв', 'назови', 'переименуй', 'озаглавь',
    'titel', 'überschrift', 'benenne', 'título', 'titulo', 'renombra', 'titre', 'renomme', 'nome', 'renomeia',
];

/** Words that make a request about a list or its items (stems, lowercase). */
const CHECKLIST_STEMS = [
    'checklist', 'list', 'todo', 'to-do', 'item', 'task', 'tick', 'check', 'cross', 'mark',
    'чек-лист', 'чеклист', 'список', 'пункт', 'задач', 'отметь', 'вычеркни', 'зачеркни', 'галочк',
    'liste', 'punkt', 'aufgabe', 'lista', 'tarea', 'elemento', 'tâche', 'élément', 'coche', 'tarefa', 'marque',
];

const hasStem = (all: string[], stems: string[]): boolean =>
    all.some((word) => stems.some((stem) => word.startsWith(stem)));

/**
 * What a request is about, so the sign-in hint can name what the AI would do
 * with it: a title, a checklist, or another change to the note.
 */
export const voiceRequestKind = (transcript: string): VoiceRequestKind => {
    const all = normalizeRequestText(transcript).match(/[\p{L}\p{N}'-]+/gu) ?? [];
    if (hasStem(all, TITLE_STEMS)) return 'title';
    if (hasStem(all, CHECKLIST_STEMS)) return 'checklist';
    return 'edit';
};
