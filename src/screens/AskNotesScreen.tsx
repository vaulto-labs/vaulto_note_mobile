import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Keyboard,
    KeyboardAvoidingView,
    Platform,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import NetInfo from '@react-native-community/netinfo';
import { useTranslation } from 'react-i18next';
import { formatAppDate } from '../utils/dateFormat';
import { useFocusEffect, useNavigation, useRoute } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ScreenContainer } from '../components/ScreenContainer';
import { MarkdownPreview } from '../components/MarkdownPreview';
import { LimitModal } from '../components/LimitModal';
import { formatModelSize } from '../components/OnDeviceModelSection';
import { recordSignInPrompt } from '../services/aiSignInPromptCounts';
import { clearAuthReturn, rememberAuthReturn, takeAuthReturnDraft } from '../utils/authReturn';
import { useNotesContext } from '../contexts/NotesContext';
import { answerFromNotes, answerFromNotesOnDevice } from '../services/AIService';
import { colors, isDarkScheme } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { deriveAutoTitleFromPlainText, richContentToAgentMarkdown, richContentToPlainText } from '../utils/richContent';
import {
    buildNoteSources,
    formatSourcesForModel,
    NoteSource,
    queryTerms,
    renderAnswerCitations,
    SearchableNote,
    splitSearchHighlights,
} from '../utils/noteSearch';
import {
    askFragments,
    formatOpenTasksAnswer,
    mayAskCloudAbout,
    parseLocalAskAnswer,
    planLocalAsk,
    planOpenTasks,
    planPlainAnswer,
    questionLanguage,
    readableFragment,
    streamingAnswerPreview,
    usesFragmentsOnly,
    sourcesToShow,
} from '../utils/localAsk';
import { useAuth } from '../hooks/useAuth';
import { getErrorMessage } from '../utils/errorMessage';
import { stripStoredTitleMarkdown } from '../utils/markdownUtils';
import { createStyles } from '../theme/createStyles';
import { haptics } from '../utils/haptics';
import { rtlFlip } from '../i18n/direction';
import { ensureLanguageLoaded } from '../i18n';
import { getEffectiveAIProvider } from '../services/effectiveProvider';
import { getLocalLLMModelStatus, isLocalLLMModelSupportedByDevice, isLocalLLMRuntimeAvailable } from '../services/LocalLLMService';
import { getCloudAIEnabled } from '../services/cloudAIConsent';
import { canUseDeviceModel, isCloudFailure } from '../services/aiFallback';
import { attachOfflineDownload, cancelOfflineDownload, downloadOfflineModels, getOfflineDownloadProgress, OfflinePlan, planOfflineModels } from '../services/offlineMode';
import { LOCAL_MODELS_ENABLED } from '../utils/featureFlags';
import { contentDateOf } from '../utils/contentDate';
import { LLM_LIMIT_REASON, usageLimitReasonOf } from '../utils/aiLimitState';

type Message =
    | { id: string; role: 'user'; text: string }
    | {
        id: string;
        role: 'assistant';
        text: string;
        sources: NoteSource[];
        /** The on-device model is still reading or writing (the sources are already shown). */
        pending?: boolean;
        /** A line under the answer: "Stopped". */
        notice?: string;
        /** Shown above the chips when they are not what the answer cites. */
        sourcesLabel?: string;
        /** Found passages shown instead of an answer (no AI here, or it failed). */
        fragments?: { source: NoteSource; text: string }[];
        highlight?: string[];
    }
    // A usage limit answered in the chat, with a way forward, instead of silence.
    | { id: string; role: 'limit'; text: string; upgrade: boolean };

/**
 * Who answers. 'cloud' and 'device' write an answer; the rest search the notes and
 * show what was found: 'sign-in' and 'download' can go further with one step (the
 * card under the results), 'search' cannot on this device.
 */
type AnswerMode =
    | { kind: 'cloud' | 'device' | 'sign-in' | 'search' }
    | { kind: 'download'; plan: OfflinePlan };

const resolveAnswerMode = async (isGuestUser: boolean): Promise<AnswerMode> => {
    const provider = await getEffectiveAIProvider();
    const onDevice = provider === 'local' || provider === 'local_llm';
    if (!onDevice && (provider !== 'vaulto_ai' || await getCloudAIEnabled())) {
        // Vaulto AI answers signed-in users only (the server rejects guests).
        return { kind: provider === 'vaulto_ai' && isGuestUser ? 'sign-in' : 'cloud' };
    }
    if (!LOCAL_MODELS_ENABLED || !isLocalLLMRuntimeAvailable()) return { kind: 'search' };
    const model = await getLocalLLMModelStatus();
    if (onDevice && model.isDownloaded) {
        const { key } = model.selectedModel;
        // The smallest model writes unreliable answers: the found passages say more.
        const writes = !usesFragmentsOnly(key) && await isLocalLLMModelSupportedByDevice(key);
        return { kind: writes ? 'device' : 'search' };
    }
    // The same plan as in Settings, so the size is the same one. Without an AI model
    // that fits this device there is nothing to offer.
    const plan = await planOfflineModels();
    return plan?.llmKey && plan.downloadBytes > 0 && !usesFragmentsOnly(plan.llmKey)
        ? { kind: 'download', plan }
        : { kind: 'search' };
};

/**
 * "Ask your notes": retrieval runs on the device over decrypted notes; only the
 * best-matching excerpts are sent to the AI, and local-only notes stay out of it
 * unless the user allowed AI for private notes.
 */
export const AskNotesScreen = () => {
    const { t, i18n } = useTranslation();
    const insets = useSafeAreaInsets();
    const navigation = useNavigation<NativeStackNavigationProp<any>>();
    const route = useRoute<any>();
    // `notes` may be narrowed by the list's search box; the chat searches everything.
    const { notes, getAllNotes, isHydrated } = useNotesContext();
    const { isAuthenticated, isGuest, user } = useAuth();
    // A question typed before signing in comes back with the screen.
    const [input, setInput] = useState(() => takeAuthReturnDraft());
    const [messages, setMessages] = useState<Message[]>([]);
    const [busy, setBusy] = useState(false);
    // The on-device model is writing an answer: the send button becomes "Stop".
    const [streaming, setStreaming] = useState(false);
    const stopRef = useRef<AbortController | null>(null);
    // Null until it is known: nothing is promised meanwhile.
    const [mode, setMode] = useState<AnswerMode | null>(null);
    const [download, setDownload] = useState<{ loaded: number; total: number } | null>(null);
    const [downloadStopped, setDownloadStopped] = useState(false);
    const [onMobileData, setOnMobileData] = useState(false);
    const followedRef = useRef<Promise<void> | null>(null);
    const scrollRef = useRef<ScrollView>(null);
    const initialAskedRef = useRef(false);
    // The latest question that got a search instead of an answer: asked again by
    // itself once the person has signed in or downloaded the AI here.
    const unansweredRef = useRef<{ question: string; recentDays?: number } | null>(null);
    const [askAgain, setAskAgain] = useState<'sign-in' | 'download' | null>(null);
    // Opened from the evening summary or the widget's "summary of the day".
    const fromDaySummary = route.params?.recentDays === 1 && !!route.params?.question;
    const isGuestUser = !isAuthenticated || isGuest;
    const canSetUpOnDevice = LOCAL_MODELS_ENABLED && isLocalLLMRuntimeAvailable();
    const writesAnswers = mode?.kind === 'cloud' || mode?.kind === 'device';

    const refreshMode = useCallback(async (): Promise<AnswerMode> => {
        // Not readable: a search always works.
        const next = await resolveAnswerMode(isGuestUser).catch((): AnswerMode => ({ kind: 'search' }));
        setMode(next);
        return next;
    }, [isGuestUser]);

    /** Shows a download to its end, whoever started it (this screen, Settings, the app's start). */
    const followDownload = useCallback((running: Promise<void> | null) => {
        if (!running || followedRef.current === running) return;
        followedRef.current = running;
        setDownloadStopped(false);
        running
            .then(() => setAskAgain('download'))
            .catch((error) => {
                if (!String(error?.message ?? '').toLowerCase().includes('cancel')) setDownloadStopped(true);
            })
            .finally(() => {
                followedRef.current = null;
                setDownload(null);
                void refreshMode();
            });
    }, [refreshMode]);

    const startDownload = (plan: OfflinePlan) => {
        haptics.light();
        setDownload({ loaded: 0, total: plan.downloadBytes });
        followDownload(downloadOfflineModels(plan, (loaded, total) => setDownload({ loaded, total })));
    };

    // Again on every return: the user may have signed in or downloaded the AI meanwhile.
    useFocusEffect(useCallback(() => {
        // Back here without finishing a sign-in: forget the pending return.
        clearAuthReturn();
        void refreshMode();
        const inFlight = getOfflineDownloadProgress();
        if (inFlight) {
            setDownload(inFlight);
            followDownload(attachOfflineDownload((loaded, total) => setDownload({ loaded, total })));
        }
    }, [followDownload, refreshMode]));

    useEffect(() => {
        if (mode?.kind !== 'download') return;
        void NetInfo.fetch().then((state) => setOnMobileData(state.type === 'cellular')).catch(() => undefined);
    }, [mode?.kind]);

    // Every readable note, tagged with what may limit sending it to a cloud AI.
    const allSearchable = useMemo<(SearchableNote & { cloudAllowed: boolean })[]>(() => (getAllNotes().length > 0 ? getAllNotes() : notes || [])
        .filter((note: any) => !note.deleted && !note.pending_delete && note.privacy !== 'hidden')
        .map((note: any) => {
            const active = (note.improvements || []).find((imp: any) => imp.is_active && !imp.deleted);
            const content = active?.content ?? note.content ?? '';
            // Markdown keeps checklist state ("- [x]"); plain text would make every
            // task look open to "Which tasks are still open?".
            const text = richContentToAgentMarkdown(content);
            // Same title the note card shows.
            const title = stripStoredTitleMarkdown(note.title || '').trim()
                || stripStoredTitleMarkdown(active?.title || '').trim()
                || deriveAutoTitleFromPlainText(richContentToPlainText(content));
            // Protected notes never reach a cloud AI; every other one may, as on its own screen.
            const cloudAllowed = mayAskCloudAbout(note);
            // "Recent" means the text changed recently, not that it was pinned.
            return { id: note.id, title, text, updatedAt: contentDateOf(note), cloudAllowed };
        })
        .filter((note) => note.text.trim().length > 0), [getAllNotes, notes]);
    const searchable = useMemo(() => allSearchable.filter((note) => note.cloudAllowed), [allSearchable]);

    // Leaving the screen stops the model: otherwise it keeps the phone busy and
    // Improve or Find tasks wait behind an answer nobody will read.
    useEffect(() => () => { stopRef.current?.abort(); }, []);

    /**
     * The answer without AI: the notes that mention the question, as links. After a
     * failed request `lead` says so first; it is never a dead end.
     */
    const answerPlainly = useCallback((
        question: string,
        stamp: string,
        notesToSearch: SearchableNote[],
        recentOnly: boolean,
        lead = '',
    ) => {
        // The lines follow the question's language, not the app's.
        const language = questionLanguage(question);
        const lng = ensureLanguageLoaded(language) ? language : undefined;
        const plan = planPlainAnswer(notesToSearch, question, { recentOnly });
        const add = (text: string, rest: Partial<Extract<Message, { role: 'assistant' }>> = {}, suffix = '') => {
            setMessages((prev) => [...prev, {
                sources: [],
                ...rest,
                id: `a-${stamp}${suffix}`,
                role: 'assistant',
                text: lead && !suffix ? `${lead}\n\n${text}` : text,
            }]);
        };
        const addTasks = (tasks: { sources: NoteSource[]; tasks: Parameters<typeof formatOpenTasksAnswer>[1] }, suffix = '') => {
            const intro = t('ask.openTasksIntro', { lng, defaultValue: 'Open tasks in your notes:' });
            const rendered = renderAnswerCitations(formatOpenTasksAnswer(intro, tasks.tasks), tasks.sources.length);
            add(rendered.text, { sources: tasks.sources }, suffix);
        };
        switch (plan.kind) {
            case 'no-notes':
                add(t('ask.noNotes', 'There are no notes to search yet.'));
                break;
            case 'not-found':
                add(t('ask.notFound', { lng, defaultValue: 'Your notes don\'t seem to mention this.' }));
                break;
            case 'tasks':
                addTasks(plan);
                break;
            default:
                add(plan.kind === 'matches'
                    ? t('ask.mentions', { lng, defaultValue: 'These notes mention it:' })
                    : t('ask.latestNotes', { lng, defaultValue: 'Your latest notes:' }), {
                    fragments: askFragments(plan.sources, question)
                        .map(({ source, text }) => ({ source, text: readableFragment(text, source.title) })),
                    highlight: plan.kind === 'matches' ? queryTerms(question) : [],
                });
                if (recentOnly) {
                    // The summary of a day or a week: what is still open is half of it.
                    const open = planOpenTasks(notesToSearch, t('ask.example3', 'Which tasks are still open?'));
                    if (open) addTasks(open, '-tasks');
                }
        }
    }, [t]);

    /**
     * On-device answer: notes that cannot answer skip the model, the sources show
     * at once, the answer streams in and can be stopped.
     */
    const askOnDevice = useCallback(async (
        question: string,
        stamp: string,
        notesToSearch: SearchableNote[],
        recentOnly: boolean,
    ) => {
        const id = `a-${stamp}`;
        const add = (message: Message) => setMessages((prev) => [...prev, message]);
        const plan = planLocalAsk(notesToSearch, question, { recentOnly });
        // Lines that stand for the answer follow the question's language, not the app's:
        // a Russian question in an English app gets a Russian "not found".
        const language = questionLanguage(question);
        const lng = ensureLanguageLoaded(language) ? language : undefined;
        const notFoundText = t('ask.notFound', { lng, defaultValue: 'Your notes don\'t seem to mention this.' });
        if (plan.kind === 'no-notes') {
            add({ id, role: 'assistant', text: t('ask.noNotes', 'There are no notes to search yet.'), sources: [] });
            return;
        }
        if (plan.kind === 'not-found') {
            add({ id, role: 'assistant', text: notFoundText, sources: [] });
            return;
        }
        if (plan.kind === 'tasks') {
            // Read from the checklists, not written by the model: complete, cited and instant.
            const intro = t('ask.openTasksIntro', { lng, defaultValue: 'Open tasks in your notes:' });
            const rendered = renderAnswerCitations(formatOpenTasksAnswer(intro, plan.tasks), plan.sources.length);
            add({ id, role: 'assistant', text: rendered.text, sources: plan.sources });
            return;
        }
        const count = plan.sources.length;
        const update = (patch: Partial<Extract<Message, { role: 'assistant' }>>) => setMessages((prev) => prev.map(
            (message) => (message.id === id && message.role === 'assistant' ? { ...message, ...patch } : message),
        ));
        add({ id, role: 'assistant', text: '', sources: plan.sources, pending: true });
        const controller = new AbortController();
        stopRef.current = controller;
        setStreaming(true);
        let latest = '';
        let shownAt = 0;
        try {
            const answer = answerFromNotesOnDevice(question, formatSourcesForModel(plan.sources), {
                language,
                signal: controller.signal,
                onPartial: (partial) => {
                    latest = partial;
                    // A re-render per token is wasted work on a phone that is busy generating.
                    const now = Date.now();
                    if (now - shownAt < 120) return;
                    shownAt = now;
                    update({ text: renderAnswerCitations(streamingAnswerPreview(partial), count).text });
                },
            });
            // "Stop" answers at once, even while the model is still loading or
            // another generation holds it; the text so far stays.
            const stopped = new Promise<null>((resolve) => {
                controller.signal.addEventListener('abort', () => resolve(null));
            });
            answer.catch(() => undefined);
            const raw = await Promise.race([answer.catch((error) => {
                if (controller.signal.aborted) return null;
                throw error;
            }), stopped]);
            const wasStopped = raw === null || controller.signal.aborted;
            const parsed = parseLocalAskAnswer(raw ?? latest);
            if (parsed.notFound && !wasStopped) {
                update({
                    pending: false,
                    text: notFoundText,
                    // Only notes that share most of the question: a note matched by one word is noise.
                    sources: sourcesToShow(plan.sources, [], true),
                    sourcesLabel: t('ask.closestNotes', 'Closest notes'),
                });
                return;
            }
            const rendered = renderAnswerCitations(parsed.notFound ? '' : parsed.text, count);
            update({
                pending: false,
                text: rendered.text || (wasStopped ? '' : t('ask.emptyAnswer', 'No answer came back. Try rephrasing the question.')),
                sources: sourcesToShow(plan.sources, rendered.cited, false),
                notice: wasStopped ? t('ask.stopped', 'Stopped') : undefined,
            });
        } catch (error) {
            // The search shown instead (see ask) replaces the empty answer.
            setMessages((prev) => prev.filter((message) => message.id !== id));
            throw error;
        } finally {
            if (stopRef.current === controller) stopRef.current = null;
            setStreaming(false);
        }
    }, [i18n, t]);

    const ask = useCallback(async (raw: string, options: { recentDays?: number; again?: boolean } = {}) => {
        const question = raw.trim();
        if (!question || busy) return;
        const stamp = `${Date.now()}`;
        // Asked again by itself: the question is already on the screen.
        if (!options.again) {
            haptics.light();
            setInput('');
            setMessages((prev) => [...prev, { id: `q-${stamp}`, role: 'user', text: question }]);
        }
        setBusy(true);
        // The weekly summary only looks at notes changed in the last days.
        const cutoff = options.recentDays ? Date.now() - options.recentDays * 24 * 60 * 60 * 1000 : 0;
        const recent = <T extends { updatedAt?: string }>(list: T[]) => (cutoff
            ? list.filter((note) => note.updatedAt && new Date(note.updatedAt).getTime() >= cutoff)
            : list);
        try {
            // Decided now, not from the last focus.
            const { kind } = await refreshMode();
            if (kind !== 'cloud' && kind !== 'device') {
                // The search has been shown already (the download brought speech only).
                if (options.again) return;
                unansweredRef.current = { question, recentDays: options.recentDays };
                answerPlainly(question, stamp, recent(allSearchable), cutoff > 0);
                return;
            }
            unansweredRef.current = null;
            // On-device AI sees every note (nothing leaves the phone) but has a
            // smaller context, so it gets fewer, shorter excerpts.
            if (kind === 'device') {
                await askOnDevice(question, stamp, recent(allSearchable), cutoff > 0);
                return;
            }
            const sources = buildNoteSources(recent(searchable), question, cutoff ? { limit: 10 } : undefined);
            if (sources.length === 0) {
                setMessages((prev) => [...prev, {
                    id: `a-${stamp}`,
                    role: 'assistant',
                    text: t('ask.noNotes', 'There are no notes to search yet.'),
                    sources: [],
                }]);
                return;
            }
            let answer: string;
            try {
                answer = await answerFromNotes(question, formatSourcesForModel(sources));
            } catch (error) {
                // No connection, a server that is down, a used-up allowance: the model on
                // this phone answers, if it writes well enough. Nothing is said about it.
                if (!isCloudFailure(error) || !(await canUseDeviceModel())
                    || usesFragmentsOnly((await getLocalLLMModelStatus()).selectedModel.key)) throw error;
                await askOnDevice(question, stamp, recent(allSearchable), cutoff > 0).catch(() => { throw error; });
                return;
            }
            // Vaulto's own model says it in a word, like the one on the phone.
            if (/\bNOT_FOUND\b/.test(answer) && parseLocalAskAnswer(answer).notFound) {
                const language = questionLanguage(question);
                const lng = ensureLanguageLoaded(language) ? language : undefined;
                setMessages((prev) => [...prev, {
                    id: `a-${stamp}`,
                    role: 'assistant',
                    text: t('ask.notFound', { lng, defaultValue: 'Your notes don\'t seem to mention this.' }),
                    sources: sourcesToShow(sources, [], true),
                    sourcesLabel: t('ask.closestNotes', 'Closest notes'),
                }]);
                return;
            }
            // "[1]" markers become superscripts matching the chips. Only list the
            // notes the answer actually cites; fall back to all used.
            const rendered = renderAnswerCitations(answer, sources.length);
            const cited = sources.filter((source) => rendered.cited.includes(source.index));
            setMessages((prev) => [...prev, {
                id: `a-${stamp}`,
                role: 'assistant',
                text: rendered.text || t('ask.emptyAnswer', 'No answer came back. Try rephrasing the question.'),
                sources: cited.length > 0 ? cited : sources,
            }]);
        } catch (error) {
            // A used-up quota is answered here, in the chat (the request asks the
            // service not to open the limit sheet): the question must not just hang.
            if (getErrorMessage(error, '').toLowerCase().includes('usage limit')) {
                const reason = usageLimitReasonOf(error);
                const resetAt = user?.current_usage_period_end_at;
                const isPro = !!user?.is_pro || (user?.plan || '').trim().toLowerCase() === 'pro';
                const text = reason && reason !== LLM_LIMIT_REASON
                    ? t('ask.limitGeneric', 'A usage limit was reached, so this question was not answered. Try again later.')
                    : resetAt
                        ? t('ask.aiLimitDate', 'This month\'s AI allowance is used up, so this question was not answered. It resets on {{date}}.', {
                            date: formatAppDate(resetAt, i18n.language),
                        })
                        : t('ask.aiLimit', 'This month\'s AI allowance is used up, so this question was not answered. It resets at the start of your next period.');
                setMessages((prev) => [...prev, { id: `l-${stamp}`, role: 'limit', text, upgrade: !isGuestUser && !isPro }]);
                return;
            }
            // Any other failure (no internet, the server, the model): the notes are here,
            // so what they say is shown instead of an error.
            console.warn('[AskNotes] No AI answer', getErrorMessage(error, ''));
            answerPlainly(question, stamp, recent(allSearchable), cutoff > 0, t('ask.noAnswerNow', 'AI could not answer just now.'));
        } finally {
            setBusy(false);
        }
    }, [allSearchable, answerPlainly, askOnDevice, busy, i18n, isGuestUser, refreshMode, searchable, t, user]);

    useEffect(() => {
        const initial = route.params?.question as string | undefined;
        // Wait for the local notes to load, or the question would find nothing.
        if (initial && !initialAskedRef.current && (isHydrated || allSearchable.length > 0)) {
            initialAskedRef.current = true;
            void ask(initial, { recentDays: route.params?.recentDays });
        }
    }, [allSearchable.length, ask, isHydrated, route.params?.question, route.params?.recentDays]);

    // Signed in, or the AI has arrived: the question that waited for it goes now.
    useEffect(() => {
        if (!askAgain || busy || (askAgain === 'sign-in' && isGuestUser)) return;
        setAskAgain(null);
        const waiting = unansweredRef.current;
        // Downloaded while the person was elsewhere: nothing starts behind their back.
        if (!waiting || (askAgain === 'download' && !navigation.isFocused())) return;
        void ask(waiting.question, { recentDays: waiting.recentDays, again: true });
    }, [ask, askAgain, busy, isGuestUser, navigation]);

    // Counted on this phone only (services/aiSignInPromptCounts).
    const offersSignIn = mode?.kind === 'sign-in';
    useEffect(() => {
        if (offersSignIn) recordSignInPrompt(fromDaySummary ? 'daily-summary' : 'ask');
    }, [fromDaySummary, offersSignIn]);

    const openSignIn = () => {
        setAskAgain('sign-in');
        // Sign-in returns here with the question, not to the library.
        rememberAuthReturn('AskNotes', input.trim() || unansweredRef.current?.question || '');
        navigation.navigate('SignIn');
    };

    // Where each question sits: found notes are read from the first one down, so a long
    // list is shown from its question, not from its end.
    const questionTops = useRef(new Map<string, number>());
    const lastQuestionId = messages.reduce<string | null>((last, message) => (message.role === 'user' ? message.id : last), null);
    const showsFoundNotes = messages.some((message, index) => index >= messages.length - 2 && message.role === 'assistant' && !!message.fragments);
    useEffect(() => {
        const timer = setTimeout(() => {
            const top = showsFoundNotes && lastQuestionId ? questionTops.current.get(lastQuestionId) : undefined;
            if (top !== undefined) scrollRef.current?.scrollTo({ y: Math.max(0, top - spacing.m), animated: true });
            else scrollRef.current?.scrollToEnd({ animated: true });
        }, 50);
        return () => clearTimeout(timer);
    }, [messages.length, busy, lastQuestionId, showsFoundNotes]);

    // With the keyboard up the input bar sits on it: no gap for the gesture bar,
    // and the last answer stays in sight above the field.
    const [keyboardShown, setKeyboardShown] = useState(false);
    useEffect(() => {
        const ios = Platform.OS === 'ios';
        const show = Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', () => {
            setKeyboardShown(true);
            setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 80);
        });
        const hide = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', () => setKeyboardShown(false));
        return () => {
            show.remove();
            hide.remove();
        };
    }, []);

    // Open tasks are read from the checklists, with or without AI.
    const tasksExample = t('ask.example3', 'Which tasks are still open?');
    const tasksExampleWorks = useMemo(() => planOpenTasks(allSearchable, tasksExample) !== null, [allSearchable, tasksExample]);
    // Only questions that will be answered here.
    const examples = writesAnswers
        ? [
            t('ask.example1', 'What did I plan for this week?'),
            t('ask.example2', 'Summarize my notes about work'),
            tasksExample,
        ]
        : mode && tasksExampleWorks ? [tasksExample] : [];

    // One quiet card with the one step that turns the search into answers.
    const downloadPercent = download && download.total > 0 ? Math.round((download.loaded / download.total) * 100) : 0;
    const offerCard = !mode || writesAnswers || mode.kind === 'search' ? null : (
        <View style={styles.limitBubble}>
            <View style={styles.limitRow}>
                <MaterialIcons name="auto-awesome" size={18} color={colors.primary} />
                <Text style={styles.limitText}>
                    {download
                        ? t('settings.voice.downloading', 'Downloading · {{percent}}%', { percent: downloadPercent })
                        : mode.kind === 'sign-in'
                            ? t('ask.offerSignIn', 'Sign in for free, and AI will write the answer from your notes.')
                            : t('ask.offerDownload', 'Download AI once, and it will write the answer from your notes right on this device.')}
                    {!download && mode.kind === 'download' && (downloadStopped || onMobileData) ? (
                        <Text style={styles.offerHint}>
                            {`\n${downloadStopped
                                ? t('localAI.downloadStopped', 'The download stopped. Check your connection and free space, then try again.')
                                : t('localAI.downloadCellular', 'You are on mobile data — Wi-Fi is recommended.')}`}
                        </Text>
                    ) : null}
                </Text>
            </View>
            {download ? (
                <View style={styles.progressRow}>
                    <View style={styles.progressTrack}>
                        <View style={[styles.progressFill, { width: `${downloadPercent}%` }]} />
                    </View>
                    <TouchableOpacity onPress={() => { void cancelOfflineDownload(); }} style={styles.limitSecondary} accessibilityRole="button">
                        <Text style={styles.limitSecondaryText}>{t('common.cancel', 'Cancel')}</Text>
                    </TouchableOpacity>
                </View>
            ) : (
                <View style={styles.limitActions}>
                    <TouchableOpacity
                        style={styles.signInButton}
                        onPress={() => { if (mode.kind === 'download') startDownload(mode.plan); else openSignIn(); }}
                        accessibilityRole="button"
                    >
                        <Text style={styles.signInText}>
                            {mode.kind === 'download'
                                ? t('settings.models.download', 'Download · {{size}}', { size: formatModelSize(mode.plan.downloadBytes, t) })
                                : t('auth.signIn', 'Sign In')}
                        </Text>
                    </TouchableOpacity>
                </View>
            )}
        </View>
    );

    return (
        <ScreenContainer>
            <View style={styles.header}>
                <TouchableOpacity
                    onPress={() => navigation.goBack()}
                    style={styles.iconButton}
                    activeOpacity={0.6}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('a11y.back', 'Back')}
                >
                    <MaterialIcons name="arrow-back" size={24} color={colors.text} style={rtlFlip} />
                </TouchableOpacity>
                {/* Once the chat starts, the large title has scrolled away: keep a small one. */}
                {messages.length > 0 && (
                    <Text style={styles.title} numberOfLines={1}>{t('ask.title', 'Ask your notes')}</Text>
                )}
            </View>

            {/* The app draws edge to edge, so on Android the window does not shrink for
                the keyboard and the field stayed under it: the view gives up the
                keyboard's height itself (as in useFormKeyboard). Its layout is measured
                from below the status bar, hence the offset. */}
            <KeyboardAvoidingView
                style={{ flex: 1 }}
                behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
                keyboardVerticalOffset={Platform.OS === 'ios' ? 60 : insets.top}
            >
                <ScrollView
                    ref={scrollRef}
                    style={{ flex: 1 }}
                    contentContainerStyle={styles.messages}
                    keyboardShouldPersistTaps="handled"
                >
                    {messages.length === 0 && (
                        <View style={styles.empty}>
                            <Text style={styles.emptyHeading} accessibilityRole="header">{t('ask.title', 'Ask your notes')}</Text>
                            <Text style={styles.subtitle}>
                                {writesAnswers || !mode
                                    ? t('ask.subtitle', 'Answers from everything you have written down, with links to the notes.')
                                    : t('ask.subtitleSearch', 'Finds the notes that mention what you ask about.')}
                            </Text>
                            {examples.length > 0 && (
                                <>
                                    <Text style={styles.emptyTitle}>{t('ask.examplesLabel', 'Try asking')}</Text>
                                    <View style={styles.examples}>
                                        {examples.map((example, index) => (
                                            <TouchableOpacity
                                                key={example}
                                                style={[styles.example, index > 0 && styles.exampleDivided]}
                                                onPress={() => { void ask(example); }}
                                                activeOpacity={0.6}
                                                accessibilityRole="button"
                                            >
                                                <Text style={styles.exampleText}>{example}</Text>
                                                <MaterialIcons name="arrow-upward" size={18} color={colors.textTertiary} />
                                            </TouchableOpacity>
                                        ))}
                                    </View>
                                </>
                            )}
                            {/* How privacy works, as a footnote rather than the first thing said. */}
                            {writesAnswers && (
                                <View style={styles.privacyFootnote}>
                                    <MaterialIcons name="lock-outline" size={14} color={colors.textTertiary} />
                                    <Text style={styles.privacyFootnoteText}>
                                        {mode?.kind === 'device'
                                            ? t('ask.privacyNoteLocal', 'Runs entirely on this device, offline — nothing is sent anywhere.')
                                            : t('ask.privacyNote', 'Notes are searched on this device; only the matching excerpts are sent to AI.')}
                                    </Text>
                                </View>
                            )}
                        </View>
                    )}
                    {messages.map((message) => {
                        if (message.role === 'user') {
                            return (
                                <View
                                    key={message.id}
                                    style={styles.userBubble}
                                    onLayout={(event) => { questionTops.current.set(message.id, event.nativeEvent.layout.y); }}
                                >
                                    <Text style={styles.userText} selectable>{message.text}</Text>
                                </View>
                            );
                        }
                        if (message.role === 'limit') {
                            return (
                                <View key={message.id} style={styles.limitBubble}>
                                    <View style={styles.limitRow}>
                                        <MaterialIcons name="auto-awesome" size={18} color={colors.primary} />
                                        <Text style={styles.limitText}>{message.text}</Text>
                                    </View>
                                    {(message.upgrade || canSetUpOnDevice) && (
                                        <View style={styles.limitActions}>
                                            {canSetUpOnDevice && (
                                                <TouchableOpacity
                                                    style={styles.limitSecondary}
                                                    onPress={() => navigation.navigate('Settings', { section: 'voice' })}
                                                    accessibilityRole="button"
                                                >
                                                    <Text style={styles.limitSecondaryText}>{t('alerts.aiSetUpOnDevice', 'Set up AI on this device')}</Text>
                                                </TouchableOpacity>
                                            )}
                                            {message.upgrade && (
                                                <TouchableOpacity
                                                    style={styles.signInButton}
                                                    onPress={() => navigation.navigate('Paywall')}
                                                    accessibilityRole="button"
                                                >
                                                    <Text style={styles.signInText}>{t('aux.upgrade', 'Upgrade')}</Text>
                                                </TouchableOpacity>
                                            )}
                                        </View>
                                    )}
                                </View>
                            );
                        }
                        return (
                            <View key={message.id} style={styles.answer}>
                                {message.pending && !message.text ? (
                                    <View style={styles.reading}>
                                        <ActivityIndicator size="small" color={colors.primary} />
                                        <Text style={styles.thinkingText}>
                                            {t('ask.readingOnDevice', 'Reading these notes on this device…')}
                                        </Text>
                                    </View>
                                ) : message.text ? (
                                    <MarkdownPreview content={message.text} fontSize={15} selectable />
                                ) : null}
                                {message.notice ? <Text style={styles.notice}>{message.notice}</Text> : null}
                                {message.fragments?.map(({ source, text }) => (
                                    <TouchableOpacity
                                        key={source.id}
                                        style={styles.fragment}
                                        onPress={() => navigation.navigate('NoteEdit', { noteId: source.id })}
                                        activeOpacity={0.6}
                                        accessibilityRole="link"
                                    >
                                        <Text style={styles.fragmentTitle} numberOfLines={1}>
                                            {source.title || t('ask.untitled', 'Untitled')}
                                        </Text>
                                        {!!text && <Text style={styles.fragmentText} numberOfLines={5}>
                                            {splitSearchHighlights(text, message.highlight || []).map((piece, index) => (
                                                <Text key={index} style={piece.match ? styles.fragmentMatch : undefined}>{piece.text}</Text>
                                            ))}
                                        </Text>}
                                    </TouchableOpacity>
                                ))}
                                {message.sourcesLabel && message.sources.length > 0 ? (
                                    <Text style={styles.sourcesLabel}>{message.sourcesLabel}</Text>
                                ) : null}
                                {message.sources.length > 0 && (
                                    <View style={styles.sources}>
                                        {message.sources.map((source) => (
                                            <TouchableOpacity
                                                key={source.id}
                                                style={styles.sourceChip}
                                                onPress={() => navigation.navigate('NoteEdit', { noteId: source.id })}
                                                hitSlop={{ top: 6, bottom: 6 }}
                                                accessibilityRole="link"
                                            >
                                                <Text style={styles.sourceIndex}>{source.index}</Text>
                                                <Text style={styles.sourceTitle} numberOfLines={1}>
                                                    {source.title || t('ask.untitled', 'Untitled')}
                                                </Text>
                                            </TouchableOpacity>
                                        ))}
                                    </View>
                                )}
                            </View>
                        );
                    })}
                    {busy && !streaming && (
                        <View style={styles.thinking}>
                            <ActivityIndicator size="small" color={colors.primary} />
                            <Text style={styles.thinkingText}>{t('ask.thinking', 'Looking through your notes…')}</Text>
                        </View>
                    )}
                    {!busy && offerCard}
                </ScrollView>

                <View style={[styles.inputBar, { paddingBottom: keyboardShown ? spacing.s : Math.max(insets.bottom, spacing.s) }]}>
                    <TextInput
                        style={styles.input}
                        value={input}
                        onChangeText={setInput}
                        placeholder={t('ask.placeholder', 'Ask a question…')}
                        placeholderTextColor={colors.textTertiary}
                        multiline
                        maxLength={500}
                        onSubmitEditing={() => { void ask(input); }}
                        blurOnSubmit
                        returnKeyType="send"
                    />
                    {streaming ? (
                        <TouchableOpacity
                            style={styles.sendButton}
                            onPress={() => { haptics.light(); stopRef.current?.abort(); }}
                            accessibilityRole="button"
                            accessibilityLabel={t('ask.stop', 'Stop')}
                        >
                            <MaterialIcons name="stop" size={22} color={colors.onPrimary} />
                        </TouchableOpacity>
                    ) : (
                        <TouchableOpacity
                            style={[styles.sendButton, (!input.trim() || busy) && styles.sendButtonDisabled]}
                            onPress={() => { void ask(input); }}
                            disabled={!input.trim() || busy}
                            accessibilityRole="button"
                            accessibilityLabel={t('ask.send', 'Ask')}
                        >
                            <MaterialIcons name="arrow-upward" size={22} color={colors.onPrimary} />
                        </TouchableOpacity>
                    )}
                </View>
            </KeyboardAvoidingView>
            <LimitModal />
        </ScreenContainer>
    );
};

const styles = createStyles(() => ({
    header: {
        width: '100%',
        maxWidth: 760,
        alignSelf: 'center',
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.xs,
        paddingTop: spacing.s,
        height: 52,
    },
    iconButton: {
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
        marginStart: -spacing.s,
    },
    title: {
        flex: 1,
        fontSize: 17,
        fontWeight: '600',
        color: colors.text,
    },
    subtitle: {
        fontSize: 15,
        lineHeight: 21,
        color: colors.textSecondary,
    },
    messages: {
        width: '100%',
        maxWidth: 760,
        alignSelf: 'center',
        paddingVertical: spacing.m,
        gap: spacing.m,
        flexGrow: 1,
    },
    empty: {
        gap: spacing.xs,
    },
    emptyHeading: {
        fontSize: 32,
        lineHeight: 38,
        fontWeight: '700',
        letterSpacing: -0.8,
        color: colors.text,
    },
    emptyTitle: {
        fontSize: 13,
        lineHeight: 18,
        color: colors.textSecondary,
        marginTop: spacing.l,
        marginBottom: spacing.xxs,
        paddingHorizontal: spacing.xs,
    },
    privacyFootnote: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: spacing.xs,
        marginTop: spacing.m,
        paddingHorizontal: spacing.xs,
    },
    privacyFootnoteText: {
        flex: 1,
        fontSize: 13,
        lineHeight: 18,
        color: colors.textTertiary,
    },
    examples: {
        borderRadius: 16,
        backgroundColor: colors.surface,
        borderWidth: isDarkScheme() ? 0 : StyleSheet.hairlineWidth,
        borderColor: colors.border,
        overflow: 'hidden',
    },
    example: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        minHeight: 52,
        paddingVertical: 12,
        paddingHorizontal: spacing.m,
    },
    exampleDivided: {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: colors.border,
    },
    exampleText: {
        flex: 1,
        fontSize: 16,
        lineHeight: 22,
        color: colors.text,
    },
    userBubble: {
        alignSelf: 'flex-end',
        maxWidth: '85%',
        backgroundColor: colors.primary,
        borderRadius: 18,
        borderBottomRightRadius: 4,
        paddingVertical: 10,
        paddingHorizontal: 14,
    },
    userText: {
        color: colors.onPrimary,
        fontSize: 15,
        lineHeight: 21,
    },
    answer: {
        alignSelf: 'stretch',
        backgroundColor: colors.surface,
        borderRadius: 16,
        borderWidth: isDarkScheme() ? 0 : StyleSheet.hairlineWidth,
        borderColor: colors.border,
        padding: spacing.m,
    },
    sources: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: spacing.xs,
        marginTop: spacing.s,
    },
    sourceChip: {
        flexDirection: 'row',
        alignItems: 'center',
        maxWidth: '100%',
        minHeight: 36,
        gap: 6,
        paddingVertical: 6,
        paddingLeft: 8,
        paddingRight: 12,
        borderRadius: 18,
        backgroundColor: colors.backgroundSecondary,
    },
    sourceIndex: {
        minWidth: 20,
        height: 20,
        borderRadius: 10,
        textAlign: 'center',
        fontSize: 12,
        lineHeight: 20,
        fontWeight: '700',
        color: colors.onPrimary,
        backgroundColor: colors.primary,
        overflow: 'hidden',
    },
    sourceTitle: {
        flexShrink: 1,
        fontSize: 13,
        color: colors.text,
    },
    limitBubble: {
        gap: spacing.m,
        padding: spacing.m,
        borderRadius: 12,
        backgroundColor: colors.backgroundSecondary,
        borderWidth: 1,
        borderColor: colors.border,
    },
    limitRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: spacing.s,
    },
    limitText: {
        flex: 1,
        color: colors.text,
        fontSize: 14,
        lineHeight: 20,
    },
    limitActions: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'flex-end',
        alignItems: 'center',
        gap: spacing.s,
    },
    limitSecondary: {
        minHeight: 48,
        justifyContent: 'center',
        paddingHorizontal: spacing.s,
    },
    limitSecondaryText: {
        color: colors.primary,
        fontSize: 14,
        fontWeight: '600',
    },
    offerHint: {
        color: colors.textSecondary,
    },
    progressRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        marginVertical: -spacing.s,
    },
    progressTrack: {
        flex: 1,
        height: 4,
        borderRadius: 2,
        overflow: 'hidden',
        backgroundColor: colors.border,
    },
    progressFill: {
        height: '100%',
        borderRadius: 2,
        backgroundColor: colors.primary,
    },
    signInButton: {
        minHeight: 48,
        justifyContent: 'center',
        paddingHorizontal: spacing.m,
        marginVertical: -spacing.s,
        borderRadius: 24,
        backgroundColor: colors.primary,
    },
    signInText: {
        color: colors.onPrimary,
        fontSize: 14,
        fontWeight: '600',
    },
    thinking: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
        paddingHorizontal: spacing.s,
    },
    thinkingText: {
        fontSize: 14,
        color: colors.textSecondary,
    },
    reading: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    notice: {
        marginTop: spacing.xs,
        fontSize: 13,
        color: colors.textTertiary,
    },
    sourcesLabel: {
        marginTop: spacing.s,
        fontSize: 13,
        color: colors.textSecondary,
    },
    fragment: {
        marginTop: spacing.s,
        padding: spacing.s,
        borderRadius: 12,
        backgroundColor: colors.backgroundSecondary,
        gap: spacing.xxs,
    },
    fragmentTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: colors.text,
    },
    fragmentText: {
        fontSize: 14,
        lineHeight: 20,
        color: colors.textSecondary,
    },
    fragmentMatch: {
        color: colors.text,
        fontWeight: '600',
    },
    inputBar: {
        width: '100%',
        maxWidth: 760,
        alignSelf: 'center',
        flexDirection: 'row',
        alignItems: 'flex-end',
        gap: spacing.s,
        paddingTop: spacing.s,
    },
    input: {
        flex: 1,
        maxHeight: 120,
        minHeight: 48,
        borderRadius: 24,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isDarkScheme() ? colors.surface : colors.border,
        backgroundColor: colors.surface,
        paddingHorizontal: spacing.m,
        paddingVertical: 10,
        fontSize: 15,
        color: colors.text,
    },
    sendButton: {
        width: 48,
        height: 48,
        borderRadius: 24,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.primary,
    },
    sendButtonDisabled: {
        opacity: 0.4,
    },
}));
