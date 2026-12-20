/**
 * "Widgets for the home screen": describe a widget in words (or by voice), AI
 * builds it, preview it, change it in words, put it on the home screen. Or
 * pick a template without AI. Saved widgets are drawn by the phone itself and
 * keep working without the network, an account, Pro or AI tokens.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator, AppState, BackHandler, Keyboard, KeyboardAvoidingView, Linking, Platform, ScrollView, StyleSheet, Switch, Text, TextInput,
    ToastAndroid, TouchableOpacity, View,
} from 'react-native';
import { useFocusEffect, useNavigation, useRoute } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { colors, isDarkScheme } from '../theme/colors';
import { spacing } from '../theme/spacing';
import { createStyles } from '../theme/createStyles';
import { rtlFlip } from '../i18n/direction';
import { appAlert } from '../components/AppAlert';
import { haptics } from '../utils/haptics';
import { UNDO_WINDOW_MS, UndoSnackbar } from '../components/UndoSnackbar';
import { useNotesContext } from '../contexts/NotesContext';
import { useAuth } from '../hooks/useAuth';
import { storage } from '../utils/storage';
import { WidgetPreview } from '../widgets/WidgetPreview';
import { LAYOUT_CELLS, LAYOUT_SIZES } from '../widgets/widgetLayout';
import {
    bindWidget, deleteWidget, ensureCalendarAccess, getCalendarEvents, getWidgetData, getWidgetState, homeScreenWidgetsAvailable, isPinSupported, listWidgets,
    newWidgetId, pinWidget, saveWidget, type PreviewEvent, type SavedWidget,
} from '../widgets/widgetBridge';
import { generateWidget } from '../widgets/widgetGeneration';
import { buildFromTemplate, WIDGET_TEMPLATES, type WidgetTemplate } from '../widgets/widgetTemplates';
import { isRefusalOnly, usesCalendar, usesNoteData, widgetDisplayName, type ValidationIssue, type WidgetSchema } from '../widgets/widgetSchema';
import { buildWidgetSnapshot, type WidgetSnapshot } from '../widgets/widgetSnapshot';
import { refreshWidgetSnapshots, toSnapshotNote } from '../widgets/useHomeWidgets';
import { previewWidgetData, refreshWidgetData } from '../widgets/widgetDataService';
import { usesServerData } from '../widgets/widgetData';
import { isLiveTranscriptionSupported, startLiveSession, type LiveSession } from '../services/liveTranscription';

const SUPPORT_EMAIL = 'support@vaultonote.com';

type Draft = {
    id: string;
    schema: WidgetSchema;
    prompt?: string;
    createdAt?: number;
    saved: boolean;
    /** Made by AI: offer "report a problem" (Play policy on generated content). */
    generated: boolean;
    warnings: ValidationIssue[];
};

type Failure = { message: string; canTryOnDevice: boolean };

export const WidgetBuilderScreen = () => {
    const { t, i18n } = useTranslation();
    const navigation = useNavigation<NativeStackNavigationProp<any>>();
    const route = useRoute<any>();
    const bindAppWidgetId: number | undefined = route.params?.bindAppWidgetId;
    const createAt: number | undefined = route.params?.create;
    const editId: string | undefined = route.params?.editId;
    const insets = useSafeAreaInsets();
    const { getAllNotes } = useNotesContext();
    const { userId } = useAuth();
    const systemDark = isDarkScheme();

    const [widgets, setWidgets] = useState<SavedWidget[] | null>(null);
    const [pinSupported, setPinSupported] = useState(false);
    const [mode, setMode] = useState<'list' | 'edit'>('list');
    const [description, setDescription] = useState('');
    const [change, setChange] = useState('');
    const [busy, setBusy] = useState<null | 'ai' | 'change'>(null);
    const [failure, setFailure] = useState<Failure | null>(null);
    const [draft, setDraft] = useState<Draft | null>(null);
    /** The size to place, picked under the preview (default: the one the widget suggests). */
    const [pinSize, setPinSize] = useState<typeof LAYOUT_SIZES[number] | null>(null);
    const [draftState, setDraftState] = useState<Record<string, unknown>>({});
    const [draftData, setDraftData] = useState<{ blocks: Record<string, unknown> }>({ blocks: {} });
    const [template, setTemplate] = useState<WidgetTemplate | null>(null);
    const [templateValues, setTemplateValues] = useState<Record<string, string>>({});
    const [templateError, setTemplateError] = useState(false);
    const [appLocked, setAppLocked] = useState(false);
    const [listening, setListening] = useState<null | 'description' | 'change'>(null);
    const sessionRef = useRef<LiveSession | null>(null);
    /** The widget before the last change in words, offered back for a while ("Changed · Undo"). */
    const [undo, setUndo] = useState<Draft | null>(null);
    const [privacyOpen, setPrivacyOpen] = useState(false);
    const [keyboardShown, setKeyboardShown] = useState(false);
    useEffect(() => {
        const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardShown(true));
        const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardShown(false));
        return () => { show.remove(); hide.remove(); };
    }, []);
    /** The phone calendar for previews (null: no access, sample rows). */
    const [calendarEvents, setCalendarEvents] = useState<PreviewEvent[] | null>(null);

    /** Counter/checklist state and server data of saved widgets, for their previews in the list. */
    const [savedExtras, setSavedExtras] = useState<Record<string, { state: Record<string, unknown>; data: { blocks: Record<string, unknown> } }>>({});
    const reload = useCallback(async () => {
        const list = await listWidgets().catch(() => []);
        setWidgets(list);
        const entries = await Promise.all(list.map(async widget => [
            widget.id,
            { state: await getWidgetState(widget.id).catch(() => ({})), data: await getWidgetData(widget.id) },
        ] as const));
        setSavedExtras(Object.fromEntries(entries));
    }, []);

    useFocusEffect(useCallback(() => {
        void reload();
        void isPinSupported().then(setPinSupported);
        if (userId) void storage.getBiometricsEnabled(userId).then(setAppLocked);
        const now = Date.now();
        void getCalendarEvents(now, now + 7 * 86_400_000).then(setCalendarEvents);
    }, [reload, userId]));

    // A change in words can be taken back for a while.
    useEffect(() => {
        if (!undo) return;
        const timer = setTimeout(() => setUndo(null), UNDO_WINDOW_MS);
        return () => clearTimeout(timer);
    }, [undo]);

    // vaultonote://widgets/new opens a new widget.
    useEffect(() => {
        if (createAt) startNew();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [createAt]);

    // The widget being edited opens again when the screen is built anew.
    useEffect(() => {
        if (!editId || mode === 'edit' || !widgets) return;
        const widget = widgets.find(item => item.id === editId);
        if (widget) void openDraft(savedDraft(widget));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editId, widgets]);

    // Back in the editor returns to the list (all is saved already).
    useFocusEffect(useCallback(() => {
        const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
            if (mode !== 'edit') return false;
            back();
            return true;
        });
        return () => subscription.remove();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mode]));

    // Back from the launcher's dialog: the list shows whether it was placed.
    useEffect(() => {
        const subscription = AppState.addEventListener('change', state => {
            if (state === 'active') void reload();
        });
        return () => subscription.remove();
    }, [reload]);

    useEffect(() => () => sessionRef.current?.stop(), []);

    const toast = (message: string) => {
        if (Platform.OS === 'android') ToastAndroid.show(message, ToastAndroid.SHORT);
    };

    // ─── voice input (on-device live text, as in the recorder) ─────────────

    const stopListening = () => {
        sessionRef.current?.stop();
        sessionRef.current = null;
        setListening(null);
    };

    const toggleListening = async (target: 'description' | 'change') => {
        if (listening) {
            stopListening();
            return;
        }
        const base = target === 'description' ? description : change;
        const set = target === 'description' ? setDescription : setChange;
        setListening(target);
        const session = await startLiveSession((i18n.language || 'en').split('-')[0], {
            onResult: (transcript) => set(`${base}${base && !base.endsWith(' ') ? ' ' : ''}${transcript}`),
            onEnd: () => stopListening(),
            onUnavailable: () => {
                setListening(null);
                appAlert(
                    t('widgets.voiceUnavailableTitle', 'Voice input is not available'),
                    t('widgets.voiceUnavailableText', 'Use the microphone on your keyboard to dictate the description.'),
                );
            },
        });
        sessionRef.current = session;
        if (!session) setListening(null);
    };

    // ─── snapshot for the preview: real notes, same privacy rules ──────────

    const snapshotNotes = useMemo(() => getAllNotes().map(toSnapshotNote), [getAllNotes, mode]);
    const snapshotFor = (schema: WidgetSchema): WidgetSnapshot | null =>
        usesNoteData(schema) ? buildWidgetSnapshot(schema, snapshotNotes, [], { now: Date.now(), appLocked }) : null;
    const previewSnapshot: WidgetSnapshot | null = useMemo(
        () => (draft ? snapshotFor(draft.schema) : null),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [draft, snapshotNotes, appLocked],
    );

    // Rates, weather, news of a widget not saved yet: asked once for the preview
    // (a saved one shows what the home screen has).
    const draftDataKey = draft && !draft.saved && usesServerData(draft.schema) ? JSON.stringify(draft.schema.blocks) : null;
    useEffect(() => {
        if (!draft || !draftDataKey) return;
        let cancelled = false;
        setDraftData({ blocks: {} });
        void previewWidgetData({ id: draft.id, schema: draft.schema }).then(next => {
            if (!cancelled) setDraftData(next);
        });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [draftDataKey]);

    // ─── actions ───────────────────────────────────────────────────────────

    const savedDraft = (widget: SavedWidget): Draft => ({
        id: widget.id, schema: widget.schema, prompt: widget.prompt, createdAt: widget.createdAt, saved: true, generated: !!widget.prompt, warnings: [],
    });

    const openDraft = async (next: Draft) => {
        setDraft(next);
        setUndo(null);
        if (next.saved) navigation.setParams({ editId: next.id });
        setPinSize(null);
        setFailure(null);
        setTemplate(null);
        setMode('edit');
        setDraftState(next.saved ? await getWidgetState(next.id) : {});
        setDraftData(next.saved ? await getWidgetData(next.id) : { blocks: {} });
    };

    const startNew = () => {
        setDraft(null);
        setUndo(null);
        navigation.setParams({ editId: undefined, create: undefined });
        setDescription('');
        setChange('');
        setFailure(null);
        setTemplate(null);
        setMode('edit');
    };

    const runGeneration = async (onDeviceOnly = false) => {
        const editing = !!draft && !!change.trim();
        const words = editing ? change : description;
        if (!words.trim() || busy) return;
        stopListening();
        Keyboard.dismiss();
        setUndo(null);
        setBusy(editing ? 'change' : 'ai');
        setFailure(null);
        try {
            const result = await generateWidget(words, { current: editing ? draft!.schema : undefined, onDeviceOnly });
            if (!result.ok) {
                setFailure({
                    message: result.reason === 'invalid'
                        ? t('widgets.errorInvalid', 'The AI could not turn this into a widget. Try other words or pick a template.')
                        : result.reason === 'cloudOff'
                            ? t('widgets.errorCloudOff', 'Cloud AI is off in Settings. You can still use a template.')
                            : result.reason === 'signin'
                                ? t('widgets.errorSignIn', 'Creating a widget in words with Vaulto AI needs an account. Sign in, pick a template below (no AI needed), or download the on-device AI in Settings.')
                                : `${t('widgets.errorFailed', 'Could not create the widget.')} ${result.message}`,
                    canTryOnDevice: result.canTryOnDevice,
                });
                return;
            }
            // Asked to change it into something impossible: the widget stays as it was.
            if (editing && isRefusalOnly(result.schema)) {
                setFailure({ message: result.schema.unsupported ?? t('widgets.errorInvalid', 'The AI could not turn this into a widget. Try other words or pick a template.'), canTryOnDevice: false });
                return;
            }
            haptics.success();
            setChange('');
            const next: Draft = {
                id: draft?.id ?? newWidgetId(),
                schema: result.schema,
                prompt: editing ? `${draft?.prompt ?? ''}\n${words}`.trim() : words,
                createdAt: draft?.createdAt,
                saved: draft?.saved ?? false,
                generated: true,
                warnings: result.warnings,
            };
            setDraft(next);
            if (editing && draft) setUndo(draft);
            // Saved at once: Back or a recreated screen loses nothing. A refusal is not a widget.
            if (!isRefusalOnly(next.schema)) await persist(next);
        } finally {
            setBusy(null);
        }
    };

    const buildTemplate = () => {
        if (!template) return;
        const result = buildFromTemplate(template.id, {
            notesLabel: t('widgets.templates.digest.notesLabel', 'Notes today'),
            tasksLabel: t('widgets.templates.digest.tasksLabel', 'Tasks for today'),
            ...templateValues,
        });
        if (!result.ok) {
            setTemplateError(true);
            return;
        }
        setTemplateError(false);
        setTemplate(null);
        // A template without a title of its own is named after it (list, picker, TalkBack).
        const schema = result.schema.title ? result.schema : { ...result.schema, title: templateTitle(template.id) };
        const next: Draft = {
            id: draft?.id ?? newWidgetId(), schema, createdAt: draft?.createdAt,
            saved: draft?.saved ?? false, generated: false, warnings: result.warnings,
        };
        setDraft(next);
        void persist(next);
    };

    /** Saves the widget (every change is saved at once); `askCalendar` false for a switch flipped. */
    const persist = async (current: Draft, askCalendar = true): Promise<boolean> => {
        try {
            // The phone's calendar: asked only now, for a widget that shows it (read on the phone, no server).
            if (askCalendar && usesCalendar(current.schema)) {
                if (!(await ensureCalendarAccess())) toast(t('widgets.calendarDenied', 'Without calendar access the widget shows only tasks from notes'));
                else if (calendarEvents === null) {
                    const now = Date.now();
                    void getCalendarEvents(now, now + 7 * 86_400_000).then(setCalendarEvents);
                }
            }
            await saveWidget({ id: current.id, schema: current.schema, prompt: current.prompt, createdAt: current.createdAt });
            setDraft(shown => (shown && shown.id === current.id ? { ...shown, saved: true } : shown));
            navigation.setParams({ editId: current.id });
            // Note blocks are filled at once, not at the next change of a note.
            if (usesNoteData(current.schema)) void refreshWidgetSnapshots(userId);
            // Rates, weather, news: asked for at once through the Vaulto server, then shown here too.
            if (usesServerData(current.schema)) {
                void refreshWidgetData({ force: true }).then(() => getWidgetData(current.id)).then(setDraftData);
            }
            await reload();
            return true;
        } catch {
            appAlert(t('widgets.saveFailed', 'Could not save the widget'));
            return false;
        }
    };

    const showManualSteps = () => appAlert(
        t('widgets.manualTitle', 'Add it from the home screen'),
        t('widgets.manualText', 'Touch and hold an empty spot on the home screen, choose Widgets, find Vaulto and drag "Vaulto: my widget" to the screen. Then tap it and choose this widget.'),
    );

    const addToHomeScreen = async () => {
        if (!draft) return;
        if (!(await persist(draft))) return;
        if (bindAppWidgetId !== undefined) {
            await bindWidget(bindAppWidgetId, draft.id);
            toast(t('widgets.bound', 'The widget on your home screen now shows it'));
            navigation.setParams({ bindAppWidgetId: undefined });
            await reload();
            return;
        }
        const shown = pinSupported && await pinWidget(draft.id, pinSize ?? draft.schema.size);
        if (!shown) showManualSteps();
        else toast(t('widgets.addAnother', 'You can add it again in another size, or several copies.'));
    };

    const removeWidget = (widget: { id: string; placed?: number }) => {
        appAlert(
            t('widgets.deleteTitle', 'Delete this widget?'),
            widget.placed
                ? t('widgets.deletePlaced', 'It is on your home screen. There it will ask to choose another widget.')
                : t('widgets.deleteText', 'You can always create it again.'),
            [
                { text: t('common.cancel', 'Cancel'), style: 'cancel' },
                {
                    text: t('common.delete', 'Delete'),
                    style: 'destructive',
                    onPress: async () => {
                        await deleteWidget(widget.id);
                        setDraft(null);
                        setMode('list');
                        navigation.setParams({ editId: undefined });
                        await reload();
                    },
                },
            ],
        );
    };

    const bindExisting = async (widget: SavedWidget) => {
        if (bindAppWidgetId === undefined) return;
        if (await bindWidget(bindAppWidgetId, widget.id)) {
            haptics.success();
            toast(t('widgets.bound', 'The widget on your home screen now shows it'));
        }
        navigation.setParams({ bindAppWidgetId: undefined });
        await reload();
    };

    const reportProblem = () => {
        const subject = encodeURIComponent('Vaulto widget: problem');
        const body = encodeURIComponent(`${t('widgets.reportBody', 'What went wrong:')}\n\n\n---\n${draft?.prompt ?? ''}`);
        void Linking.openURL(`mailto:${SUPPORT_EMAIL}?subject=${subject}&body=${body}`).catch(() => undefined);
    };

    const updateSchema = (patch: Partial<WidgetSchema>) => {
        if (!draft) return;
        const schema = { ...draft.schema, ...patch } as WidgetSchema;
        if (patch.includeProtected === false) delete schema.includeProtected;
        if (patch.titlesWhenLocked === false) delete schema.titlesWhenLocked;
        const next = { ...draft, schema };
        setDraft(next);
        void persist(next, false);
    };

    const undoChange = () => {
        if (!undo) return;
        const previous = undo;
        setUndo(null);
        setDraft(previous);
        void persist(previous, false);
    };

    // ─── rendering ─────────────────────────────────────────────────────────

    const back = () => {
        stopListening();
        if (mode === 'edit') {
            setMode('list');
            setDraft(null);
            setUndo(null);
            Keyboard.dismiss();
            navigation.setParams({ editId: undefined });
            return;
        }
        navigation.goBack();
    };

    const micButton = (target: 'description' | 'change') => isLiveTranscriptionSupported() ? (
        <TouchableOpacity
            onPress={() => { void toggleListening(target); }}
            style={[styles.micButton, listening === target && styles.micButtonActive]}
            accessibilityRole="button"
            accessibilityLabel={listening === target ? t('widgets.stopDictation', 'Stop dictation') : t('widgets.dictate', 'Dictate')}
        >
            <MaterialIcons name={listening === target ? 'stop' : 'mic'} size={22} color={listening === target ? colors.onPrimary : colors.primary} />
        </TouchableOpacity>
    ) : null;

    const templateTitle = (id: string) => t(`widgets.templates.${id}.name`, id);

    const renderTemplateForm = (item: WidgetTemplate) => (
        <View style={styles.card}>
            <Text style={styles.cardTitle}>{templateTitle(item.id)}</Text>
            {item.fields.map(field => {
                const label = t(`widgets.templates.${item.id}.${field.key}`, field.key);
                const value = templateValues[field.key] ?? item.defaults[field.key] ?? '';
                const set = (next: string) => setTemplateValues(values => ({ ...values, [field.key]: next }));
                if (field.kind === 'choice') {
                    return (
                        <View key={field.key} style={styles.field}>
                            <Text style={styles.fieldLabel}>{label}</Text>
                            <View style={styles.chips}>
                                {field.options.map(option => (
                                    <TouchableOpacity
                                        key={option}
                                        onPress={() => set(option)}
                                        style={[styles.chip, value === option && styles.chipActive]}
                                        accessibilityRole="radio"
                                        accessibilityState={{ selected: value === option }}
                                    >
                                        <Text style={[styles.chipText, value === option && styles.chipTextActive]}>{t(`widgets.options.${option}`, option)}</Text>
                                    </TouchableOpacity>
                                ))}
                            </View>
                        </View>
                    );
                }
                return (
                    <View key={field.key} style={styles.field}>
                        <Text style={styles.fieldLabel}>{label}</Text>
                        <TextInput
                            style={[styles.input, field.kind === 'lines' && styles.inputMultiline]}
                            value={value}
                            onChangeText={set}
                            multiline={field.kind === 'lines'}
                            keyboardType={field.kind === 'number' ? 'number-pad' : 'default'}
                            placeholder={field.kind === 'date' ? 'YYYY-MM-DD' : field.kind === 'lines' ? t('widgets.onePerLine', 'One per line') : field.kind === 'tag' ? '#tag' : ''}
                            placeholderTextColor={colors.textTertiary}
                            autoCapitalize={field.kind === 'tag' ? 'none' : 'sentences'}
                        />
                    </View>
                );
            })}
            {templateError && <Text style={styles.errorText}>{t('widgets.templateIncomplete', 'Fill in the fields above (dates as YYYY-MM-DD).')}</Text>}
            <View style={styles.rowButtons}>
                <TouchableOpacity onPress={() => setTemplate(null)} style={styles.secondaryButton} accessibilityRole="button">
                    <Text style={styles.secondaryButtonText}>{t('common.cancel', 'Cancel')}</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={buildTemplate} style={styles.primaryButton} accessibilityRole="button">
                    <Text style={styles.primaryButtonText}>{t('widgets.build', 'Build')}</Text>
                </TouchableOpacity>
            </View>
        </View>
    );

    const renderEditor = () => (
        <>
            {/* A refusal is not a widget: the description stays to be put differently. */}
            {(!draft || (!draft.saved && isRefusalOnly(draft.schema))) && (
                <View style={styles.card}>
                    <Text style={styles.cardTitle}>{t('widgets.describeTitle', 'Describe your widget')}</Text>
                    <View style={styles.inputRow}>
                        <TextInput
                            style={[styles.input, styles.inputMultiline, { flex: 1 }]}
                            value={description}
                            onChangeText={setDescription}
                            editable={!busy}
                            multiline
                            maxLength={1000}
                            placeholder={t('widgets.describePlaceholder', 'For example: days until my vacation on 1 July')}
                            placeholderTextColor={colors.textTertiary}
                        />
                        {micButton('description')}
                    </View>
                    <TouchableOpacity
                        onPress={() => { void runGeneration(); }}
                        style={[styles.primaryButton, (!description.trim() || !!busy) && styles.disabled]}
                        disabled={!description.trim() || !!busy}
                        accessibilityRole="button"
                    >
                        {busy ? (
                            <View style={styles.listRow}>
                                <ActivityIndicator color={colors.onPrimary} />
                                <Text style={styles.primaryButtonText}>{t('widgets.generating', 'Building your widget…')}</Text>
                            </View>
                        ) : <Text style={styles.primaryButtonText}>{t('widgets.create', 'Create with AI')}</Text>}
                    </TouchableOpacity>
                    <Text style={styles.hint}>{t('widgets.aiHint', 'AI is used only to build it. Only your description is sent, never your notes.')}</Text>
                </View>
            )}

            {failure && (
                <View style={[styles.card, styles.failureCard]}>
                    <Text style={styles.failureText}>{failure.message}</Text>
                    {failure.canTryOnDevice && (
                        <TouchableOpacity onPress={() => { void runGeneration(true); }} style={styles.secondaryButton} accessibilityRole="button">
                            <Text style={styles.secondaryButtonText}>{t('widgets.tryOnDevice', 'Try with the AI on this phone')}</Text>
                        </TouchableOpacity>
                    )}
                </View>
            )}

            {draft && isRefusalOnly(draft.schema) && (
                <View style={[styles.card, styles.failureCard]}>
                    <Text style={styles.failureText}>{draft.schema.unsupported}</Text>
                    <Text style={styles.hint}>{t('widgets.refusalHint', 'Nothing of this can be shown on a widget. Describe it differently or pick a template below.')}</Text>
                    {draft.saved && (
                        <TouchableOpacity onPress={() => removeWidget(draft)} style={styles.secondaryButton} accessibilityRole="button">
                            <Text style={[styles.secondaryButtonText, { color: colors.error }]}>{t('common.delete', 'Delete')}</Text>
                        </TouchableOpacity>
                    )}
                </View>
            )}

            {draft && !isRefusalOnly(draft.schema) && (
                <>
                    <View style={styles.previewStage}>
                        <View style={busy === 'change' ? styles.previewBusy : null}>
                            <WidgetPreview
                                schema={draft.schema} state={draftState} snapshot={previewSnapshot} data={draftData} events={calendarEvents}
                                systemDark={systemDark} maxWidth={320} size={pinSize ?? draft.schema.size}
                            />
                        </View>
                        {busy === 'change' && <ActivityIndicator style={StyleSheet.absoluteFill} color={colors.primary} size="large" />}
                    </View>
                    {bindAppWidgetId === undefined && (
                        <View style={styles.sizeGrid} accessibilityRole="radiogroup" accessibilityLabel={t('widgets.sizesTitle', 'Size on the home screen')}>
                            {LAYOUT_SIZES.map(size => {
                                const active = (pinSize ?? draft.schema.size) === size;
                                return (
                                    <TouchableOpacity
                                        key={size}
                                        onPress={() => setPinSize(size)}
                                        style={[styles.sizeOption, active && styles.sizeOptionActive]}
                                        accessibilityRole="radio"
                                        accessibilityState={{ selected: active }}
                                        accessibilityLabel={`${t(`widgets.size.${size}`, size)} ${LAYOUT_CELLS[size]}`}
                                    >
                                        <View pointerEvents="none" style={styles.sizeThumb}>
                                            <WidgetPreview
                                                schema={draft.schema} state={draftState} snapshot={previewSnapshot} data={draftData} events={calendarEvents}
                                                systemDark={systemDark} size={size} maxWidth={size === 'medium' || size === 'large' ? 120 : 60}
                                            />
                                        </View>
                                        <Text style={[styles.sizeLabel, active && { color: colors.primary }]} numberOfLines={1}>
                                            {`${t(`widgets.size.${size}`, size)} · ${LAYOUT_CELLS[size]}`}
                                        </Text>
                                    </TouchableOpacity>
                                );
                            })}
                        </View>
                    )}
                    {!!draft.schema.unsupported && (
                        <View style={styles.notice}>
                            <MaterialIcons name="info-outline" size={18} color={colors.warning} />
                            <Text style={styles.noticeText}>{draft.schema.unsupported}</Text>
                        </View>
                    )}
                    {draft.warnings.some(w => w.code === 'size_grown') && (
                        <Text style={styles.hint}>{t('widgets.sizeGrown', 'Made bigger so everything fits.')}</Text>
                    )}
                    {usesNoteData(draft.schema) && (
                        <View style={styles.card}>
                            <TouchableOpacity
                                onPress={() => setPrivacyOpen(open => !open)}
                                style={styles.disclosure}
                                accessibilityRole="button"
                                accessibilityState={{ expanded: privacyOpen }}
                            >
                                <MaterialIcons name="lock-outline" size={20} color={colors.textSecondary} />
                                <View style={{ flex: 1 }}>
                                    <Text style={styles.switchLabel}>{t('widgets.privacyTitle', 'Privacy on the home screen')}</Text>
                                    <Text style={styles.hint} numberOfLines={1}>
                                        {draft.schema.privacy === 'counts' ? t('widgets.countsOnly', 'Numbers only, no note titles') : t('widgets.privacyTitles', 'Note titles are shown')}
                                    </Text>
                                </View>
                                <MaterialIcons name={privacyOpen ? 'expand-less' : 'expand-more'} size={24} color={colors.textTertiary} />
                            </TouchableOpacity>
                            {privacyOpen && (
                                <>
                                    <Text style={styles.hint}>{t('widgets.privacyHint', 'Anyone holding your phone sees the widget. Notes update when you open Vaulto.')}</Text>
                                    <PrivacySwitch
                                        label={t('widgets.countsOnly', 'Numbers only, no note titles')}
                                        value={draft.schema.privacy === 'counts'}
                                        onChange={value => updateSchema({ privacy: value ? 'counts' : 'titles' })}
                                    />
                                    {appLocked && draft.schema.privacy !== 'counts' && (
                                        <PrivacySwitch
                                            label={t('widgets.titlesWhenLocked', 'Show titles although the app lock is on')}
                                            value={draft.schema.titlesWhenLocked === true}
                                            onChange={value => updateSchema({ titlesWhenLocked: value })}
                                        />
                                    )}
                                    <PrivacySwitch
                                        label={t('widgets.includeProtected', 'Include protected, hidden and phone-only notes')}
                                        value={draft.schema.includeProtected === true}
                                        onChange={value => updateSchema({ includeProtected: value })}
                                    />
                                </>
                            )}
                        </View>
                    )}
                    <View style={styles.footerLinks}>
                        {draft.saved && (
                            <TouchableOpacity onPress={() => removeWidget(draft)} accessibilityRole="button" style={styles.linkButton}>
                                <Text style={[styles.linkText, { color: colors.error }]}>{t('widgets.deleteWidget', 'Delete widget')}</Text>
                            </TouchableOpacity>
                        )}
                        {draft.generated && (
                            <TouchableOpacity onPress={reportProblem} accessibilityRole="link" style={styles.linkButton}>
                                <Text style={styles.linkText}>{t('widgets.report', 'Report a problem with this widget')}</Text>
                            </TouchableOpacity>
                        )}
                    </View>
                </>
            )}

            {(!draft || (!draft.saved && isRefusalOnly(draft.schema))) && (
                <>
                    <Text style={styles.sectionLabel}>{t('widgets.orTemplate', 'Or pick a template (no AI needed)')}</Text>
                    {template ? renderTemplateForm(template) : (
                        <View style={styles.chips}>
                            {WIDGET_TEMPLATES.map(item => (
                                <TouchableOpacity
                                    key={item.id}
                                    onPress={() => { setTemplate(item); setTemplateValues({}); setTemplateError(false); }}
                                    style={styles.templateChip}
                                    accessibilityRole="button"
                                >
                                    <Text style={styles.chipText}>{templateTitle(item.id)}</Text>
                                </TouchableOpacity>
                            ))}
                        </View>
                    )}
                </>
            )}
        </>
    );

    /** Pinned under the editor: change it in words, put it on the home screen. */
    const renderDock = () => draft && !isRefusalOnly(draft.schema) ? (
        <View style={[styles.dock, { paddingBottom: keyboardShown ? spacing.s : Math.max(insets.bottom, spacing.s) }]}>
            <UndoSnackbar docked message={undo ? t('widgets.changed', 'Changed') : null} onUndo={undoChange} />
            <View style={styles.inputRow}>
                <TextInput
                    style={[styles.input, { flex: 1 }]}
                    value={change}
                    onChangeText={setChange}
                    maxLength={500}
                    editable={!busy}
                    placeholder={busy === 'change' ? t('widgets.changing', 'Changing…') : t('widgets.changeTitle', 'Change in words')}
                    placeholderTextColor={colors.textTertiary}
                    onSubmitEditing={() => { void runGeneration(); }}
                    returnKeyType="send"
                    accessibilityLabel={t('widgets.changePlaceholder', 'For example: make it green and add the date')}
                />
                {change.trim() ? (
                    <TouchableOpacity
                        onPress={() => { void runGeneration(); }}
                        disabled={!!busy}
                        style={[styles.micButton, !!busy && styles.disabled]}
                        accessibilityRole="button"
                        accessibilityLabel={t('widgets.applyChange', 'Apply')}
                    >
                        {busy === 'change' ? <ActivityIndicator color={colors.primary} /> : <MaterialIcons name="send" size={20} color={colors.primary} style={rtlFlip} />}
                    </TouchableOpacity>
                ) : micButton('change')}
            </View>
            <TouchableOpacity onPress={() => { void addToHomeScreen(); }} style={[styles.primaryButton, styles.dockButton]} accessibilityRole="button">
                <Text style={styles.primaryButtonText}>
                    {bindAppWidgetId !== undefined
                        ? t('widgets.showOnPlaced', 'Show on the new widget')
                        : `${t('widgets.addToHome', 'Add to home screen')} · ${LAYOUT_CELLS[pinSize ?? draft.schema.size]}`}
                </Text>
            </TouchableOpacity>
        </View>
    ) : null;

    const renderList = () => (
        <>
            {bindAppWidgetId !== undefined && (
                <View style={[styles.card, styles.bindCard]}>
                    <Text style={styles.cardTitle}>{t('widgets.bindTitle', 'Choose what the new widget shows')}</Text>
                    <Text style={styles.hint}>{t('widgets.bindHint', 'Tap one of your widgets below, or create a new one.')}</Text>
                </View>
            )}
            <TouchableOpacity onPress={startNew} style={styles.primaryButton} accessibilityRole="button">
                <Text style={styles.primaryButtonText}>{t('widgets.new', 'Create a widget')}</Text>
            </TouchableOpacity>
            {!homeScreenWidgetsAvailable() && (
                <Text style={styles.hint}>{t('widgets.androidOnly', 'Home-screen widgets work on Android for now.')}</Text>
            )}
            {widgets === null ? (
                <ActivityIndicator style={{ marginTop: spacing.xl }} color={colors.textSecondary} />
            ) : widgets.length === 0 ? (
                <Text style={styles.emptyText}>{t('widgets.empty', 'No widgets yet. Describe one in words: a countdown, a habit tracker, a checklist, buttons to record into a tag, your tasks, the weather…')}</Text>
            ) : widgets.map(widget => (
                <TouchableOpacity
                    key={widget.id}
                    style={[styles.card, styles.listCard]}
                    onPress={() => {
                        if (bindAppWidgetId !== undefined) void bindExisting(widget);
                        else void openDraft(savedDraft(widget));
                    }}
                    accessibilityRole="button"
                >
                    <View pointerEvents="none" style={styles.listThumb}>
                        <WidgetPreview
                            schema={widget.schema}
                            state={savedExtras[widget.id]?.state}
                            snapshot={snapshotFor(widget.schema)}
                            data={savedExtras[widget.id]?.data}
                            events={calendarEvents}
                            systemDark={systemDark}
                            maxWidth={widget.schema.size === 'small' ? 72 : 120}
                        />
                    </View>
                    <View style={{ flex: 1 }}>
                        <Text style={styles.cardTitle} numberOfLines={2}>{widgetDisplayName(widget.schema) || t('widgets.untitled', 'Widget')}</Text>
                        <Text style={styles.hint}>
                            {widget.placed > 0
                                ? t('widgets.placed', { count: widget.placed, defaultValue: 'On the home screen: {{count}}' })
                                : t('widgets.notPlaced', 'Not on the home screen')}
                        </Text>
                    </View>
                    <MaterialIcons name={bindAppWidgetId !== undefined ? 'add-to-home-screen' : 'chevron-right'} size={24} color={colors.textTertiary} style={rtlFlip} />
                </TouchableOpacity>
            ))}
        </>
    );

    return (
        <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
            <View style={styles.topBar}>
                <TouchableOpacity onPress={back} style={styles.backButton} hitSlop={8} accessibilityRole="button" accessibilityLabel={t('a11y.back', 'Back')}>
                    <MaterialIcons name="arrow-back" size={24} color={colors.text} style={rtlFlip} />
                </TouchableOpacity>
            </View>
            {/* Edge to edge, the window does not shrink for the keyboard: this view gives up its
                height so the bottom panel stays above it (as on AskNotes). */}
            <KeyboardAvoidingView
                style={{ flex: 1 }}
                behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
                keyboardVerticalOffset={Platform.OS === 'ios' ? 60 : insets.top}
            >
            <ScrollView contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
                <View style={styles.heading}>
                    <Text style={styles.headerTitle} accessibilityRole="header">
                        {mode === 'edit'
                            ? (draft && !isRefusalOnly(draft.schema) ? widgetDisplayName(draft.schema) || t('widgets.editTitle', 'Edit widget') : t('widgets.new', 'Create a widget'))
                            : t('widgets.title', 'Home-screen widgets')}
                    </Text>
                    {mode === 'list' && (
                        <Text style={styles.headerSubtitle}>
                            {t('widgets.subtitle', 'Describe any widget in words. Once made, it works on its own: offline, without a subscription or AI.')}
                        </Text>
                    )}
                </View>
                {mode === 'edit' ? renderEditor() : renderList()}
            </ScrollView>
            {mode === 'edit' && renderDock()}
            </KeyboardAvoidingView>
        </SafeAreaView>
    );
};

const PrivacySwitch: React.FC<{ label: string; value: boolean; onChange: (value: boolean) => void }> = ({ label, value, onChange }) => (
    <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>{label}</Text>
        <Switch
            value={value}
            onValueChange={onChange}
            trackColor={{ false: colors.borderHover, true: colors.primary }}
            thumbColor={colors.onPrimary}
            accessibilityLabel={label}
        />
    </View>
);

const styles = createStyles(() => ({
    container: { flex: 1, backgroundColor: colors.background },
    topBar: {
        width: '100%', maxWidth: 760, alignSelf: 'center', flexDirection: 'row', alignItems: 'center',
        paddingHorizontal: spacing.xs, paddingTop: spacing.s, height: 52,
    },
    backButton: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
    list: {
        width: '100%', maxWidth: 760, alignSelf: 'center', paddingHorizontal: spacing.m, paddingTop: spacing.xs,
        gap: spacing.s, paddingBottom: spacing.xxl * 2,
    },
    heading: { gap: spacing.xs, marginBottom: spacing.m },
    headerTitle: { fontSize: 32, lineHeight: 38, fontWeight: '700', letterSpacing: -0.8, color: colors.text },
    headerSubtitle: { fontSize: 15, lineHeight: 21, color: colors.textSecondary },
    card: {
        padding: spacing.m, borderRadius: 14, backgroundColor: colors.surface, gap: spacing.s,
        borderWidth: StyleSheet.hairlineWidth, borderColor: isDarkScheme() ? colors.surface : colors.border,
    },
    bindCard: { borderColor: colors.primary },
    failureCard: { backgroundColor: colors.errorLight },
    failureText: { fontSize: 14, lineHeight: 20, color: colors.text },
    cardTitle: { fontSize: 16, lineHeight: 21, fontWeight: '600', color: colors.text },
    sectionLabel: { fontSize: 13, fontWeight: '600', color: colors.textSecondary, marginTop: spacing.m },
    hint: { fontSize: 13, lineHeight: 18, color: colors.textSecondary },
    emptyText: { fontSize: 15, lineHeight: 21, color: colors.textSecondary, marginTop: spacing.m },
    errorText: { fontSize: 13, color: colors.error },
    field: { gap: spacing.xs },
    fieldLabel: { fontSize: 13, fontWeight: '600', color: colors.textSecondary },
    input: {
        minHeight: 44, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
        color: colors.text, backgroundColor: colors.background, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    },
    inputMultiline: { minHeight: 88, textAlignVertical: 'top' },
    inputRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.s },
    micButton: {
        width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primaryLight,
    },
    micButtonActive: { backgroundColor: colors.primary },
    primaryButton: {
        minHeight: 48, borderRadius: 24, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center',
        paddingHorizontal: spacing.m, flex: 1,
    },
    primaryButtonText: { color: colors.onPrimary, fontSize: 16, fontWeight: '600' },
    secondaryButton: {
        minHeight: 44, borderRadius: 22, backgroundColor: colors.backgroundSecondary, alignItems: 'center', justifyContent: 'center',
        paddingHorizontal: spacing.m, flex: 1,
    },
    secondaryButtonText: { color: colors.text, fontSize: 15, fontWeight: '500' },
    disabled: { opacity: 0.5 },
    rowButtons: { flexDirection: 'row', gap: spacing.s },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.s },
    chip: { paddingHorizontal: 14, minHeight: 36, borderRadius: 18, justifyContent: 'center', backgroundColor: colors.backgroundSecondary },
    chipActive: { backgroundColor: colors.primary },
    chipText: { fontSize: 14, color: colors.text },
    chipTextActive: { color: colors.onPrimary },
    templateChip: {
        paddingHorizontal: 14, minHeight: 40, borderRadius: 20, justifyContent: 'center', backgroundColor: colors.surface,
        borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    },
    previewStage: { alignItems: 'center', justifyContent: 'center', paddingVertical: spacing.m },
    previewBusy: { opacity: 0.35 },
    // Two by two: every size in view, none off the edge.
    sizeGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.s },
    sizeOption: {
        flexBasis: '47%', flexGrow: 1, alignItems: 'center', justifyContent: 'flex-end', padding: spacing.s, borderRadius: 12,
        borderWidth: 2, borderColor: colors.border, minHeight: 112,
    },
    sizeOptionActive: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
    sizeThumb: { flex: 1, justifyContent: 'center' },
    listCard: { flexDirection: 'row', alignItems: 'center', gap: spacing.m, paddingVertical: spacing.s },
    listThumb: { width: 120, alignItems: 'center' },
    disclosure: { flexDirection: 'row', alignItems: 'center', gap: spacing.s, minHeight: 48 },
    footerLinks: { alignItems: 'center' },
    dock: {
        width: '100%', maxWidth: 760, alignSelf: 'center', gap: spacing.s, paddingHorizontal: spacing.m, paddingTop: spacing.s,
        backgroundColor: colors.background, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border,
    },
    dockButton: { flex: 0 },
    sizeLabel: { fontSize: 13, fontWeight: '600', color: colors.text, marginTop: 4 },
    notice: { flexDirection: 'row', gap: spacing.s, padding: spacing.s, borderRadius: 10, backgroundColor: colors.warningLight },
    noticeText: { flex: 1, fontSize: 13, lineHeight: 18, color: colors.text },
    privacy: { gap: spacing.xs },
    switchRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.s, minHeight: 44 },
    switchLabel: { flex: 1, fontSize: 14, color: colors.text },
    listRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.s },
    linkButton: { alignSelf: 'center', paddingVertical: spacing.xs, minHeight: 44, justifyContent: 'center' },
    linkText: { fontSize: 13, color: colors.textSecondary, textDecorationLine: 'underline' },
}));
