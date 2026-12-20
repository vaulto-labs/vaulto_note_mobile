/**
 * The widget as it will look on the home screen, drawn with React Native from
 * the same schema and the same rules (widgetRuntime.ts) the native renderer
 * uses. Approximate in pixels, exact in content.
 */
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { widgetDisplayName, type WidgetBlock, type WidgetIcon, type WidgetSchema } from './widgetSchema';
import { countdownCaption, countdownDays, periodKey, quoteIndex } from './widgetRuntime';
import type { WidgetSnapshot } from './widgetSnapshot';
import type { DataView } from './widgetData';
import type { PreviewEvent } from './widgetBridge';
import { DAY_PERIOD_RATIO, isLone, isNarrow, isSparse, NARROW_CLOCK_SP, planBlocks, splitDayPeriod, type LayoutSize } from './widgetLayout';

const SIZES: Record<LayoutSize, { width: number; height: number }> = {
    tiny: { width: 160, height: 96 },
    small: { width: 168, height: 168 },
    tall: { width: 168, height: 336 },
    medium: { width: 336, height: 168 },
    large: { width: 336, height: 336 },
};

const ICONS: Record<WidgetIcon, keyof typeof MaterialIcons.glyphMap> = {
    mic: 'mic', edit: 'edit', ask: 'chat-bubble-outline', note: 'description', tag: 'local-offer',
    link: 'link', app: 'apps', check: 'check', star: 'star', heart: 'favorite', clock: 'schedule',
};

const isDark = (hex: string) => {
    const n = parseInt(hex.slice(1), 16);
    return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255 < 0.6;
};

type Palette = { bg: string; text: string; secondary: string; accent: string; buttonBg: string; buttonContent: string };

const paletteOf = (schema: WidgetSchema, systemDark: boolean): Palette => {
    const accent = schema.accent;
    const background = schema.background === 'auto' ? (systemDark ? 'dark' : 'light') : schema.background;
    if (background === 'accent') {
        const on = isDark(accent) ? '#FFFFFF' : '#1A1A1A';
        return { bg: accent, text: on, secondary: `${on}CC`, accent: on, buttonBg: `${on}33`, buttonContent: on };
    }
    if (background === 'dark') return { bg: '#181B1F', text: '#ECEEF1', secondary: '#9AA3AD', accent, buttonBg: `${accent}40`, buttonContent: accent };
    return { bg: '#FFFFFF', text: '#1A1A1A', secondary: '#66707A', accent, buttonBg: `${accent}2E`, buttonContent: accent };
};

type Props = {
    schema: WidgetSchema;
    /** Tap state stored natively ("<block>:v" etc.), when known. */
    state?: Record<string, unknown>;
    snapshot?: WidgetSnapshot | null;
    /** Server data ready to show, as stored for the home screen. */
    data?: { blocks: Record<string, unknown> };
    systemDark: boolean;
    /** Fit into this width (the list shows smaller copies). */
    maxWidth?: number;
    /** The size drawn (default: the widget's suggested size); content is cut as on the home screen. */
    size?: LayoutSize;
    /** The phone calendar's events from now on (null: no access, sample rows are shown greyed). */
    events?: PreviewEvent[] | null;
};

/** Rows shown greyed when the calendar cannot be read, as in the launcher's sample. */
const SAMPLE_EVENTS = (now: Date, t: (key: string, fallback: string) => string): PreviewEvent[] => [
    { title: t('widgets.sampleEvent1', 'Team call'), begin: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10).getTime(), allDay: false },
    { title: t('widgets.sampleEvent2', 'Lunch with Anna'), begin: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 13, 30).getTime(), allDay: false },
];

export const WidgetPreview: React.FC<Props> = ({ schema, state = {}, snapshot, data, systemDark, maxWidth, size: layoutSize = schema.size, events }) => {
    const { t, i18n } = useTranslation();
    const palette = paletteOf(schema, systemDark);
    const size = SIZES[layoutSize];
    const tiny = layoutSize === 'tiny';
    // 2x2 and tall: the counter stacks its buttons under the number (same as the home screen).
    const stacked = isNarrow(layoutSize) && !tiny;
    const scale = maxWidth && maxWidth < size.width ? maxWidth / size.width : 1;
    const now = new Date();
    const lang = i18n.language || 'en';
    const planned = planBlocks(schema, layoutSize);
    // Free room shared out as on the home screen (AiWidgetRenderer): little content centred,
    // closing buttons at the bottom, a lone number larger on 4x4 and tall.
    const sample = events == null;
    const calendar = events ?? SAMPLE_EVENTS(now, (key, fallback) => t(key, fallback));
    // Rows a list really shows (as counted by AiWidgetRenderer while drawing).
    const drawnRows = (block: WidgetBlock): number | undefined => {
        const limit = planned.find(item => item.block === block)?.limit ?? 6;
        const rows = snapshot?.blocks[block.id]?.rows?.length ?? 0;
        if (block.type === 'notes' || block.type === 'tasks' || block.type === 'meetings') return Math.max(1, Math.min(rows, limit));
        if (block.type === 'agenda') return Math.max(1, Math.min(rows + (block.events ? calendar.length : 0), limit));
        if (block.type === 'events' && block.range !== 'next') return Math.max(1, Math.min(calendar.length, limit));
        return undefined;
    };
    const sparse = isSparse(planned, layoutSize, drawnRows);
    const buttonsLast = !tiny && planned.length > 1 && planned[planned.length - 1].block.type === 'buttons';
    const bigStyle = isLone(planned, layoutSize) && (layoutSize === 'large' || layoutSize === 'tall') ? styles.hero : styles.big;
    const timeOf = (at: number) => new Date(at).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
    const untilOf = (event: PreviewEvent) => {
        const minutes = Math.round((event.begin - now.getTime()) / 60000);
        if (event.allDay) return t('widgets.native.allDay', 'All day');
        if (minutes <= 0) return t('widgets.native.now', 'Now');
        if (minutes < 60) return t('widgets.native.inMinutes', 'in {n} min').replace('{n}', String(minutes));
        return timeOf(event.begin);
    };

    const stateNumber = (block: WidgetBlock, key: string) => {
        const value = state[`${block.id}:${key}`];
        return typeof value === 'number' ? value : 0;
    };
    const inPeriod = (block: WidgetBlock & { reset: Parameters<typeof periodKey>[0] }) =>
        (state[`${block.id}:p`] ?? '') === periodKey(block.reset, now);

    // One line on a 2x1 widget: the value, then what it is.
    // A 2x1 widget: the value over what it is, at most one round button (as ai_widget_tiny.xml).
    const tinyValue = (key: string, value: React.ReactNode, caption: string, action?: React.ComponentProps<typeof MaterialIcons>['name']) => (
        <View key={key} style={[styles.row, { flex: 1 }]}>
            <View style={{ flex: 1 }}>
                <Text style={[styles.tinyValue, { color: palette.accent }]} numberOfLines={1}>{value}</Text>
                {!!caption && <Text style={{ color: palette.secondary, fontSize: 13, marginTop: 2 }} numberOfLines={2}>{caption}</Text>}
            </View>
            {!!action && <View style={[styles.circle, { marginStart: 6 }]}><MaterialIcons name={action} size={20} color={palette.accent} /></View>}
        </View>
    );

    const renderBlock = (block: WidgetBlock, limit?: number) => {
        const rowsLimit = limit ?? 6;
        switch (block.type) {
            case 'header':
                return <Text key={block.id} style={[styles.header, { color: palette.text }]} numberOfLines={1}>{block.text}</Text>;
            case 'text':
                return (
                    <Text
                        key={block.id}
                        numberOfLines={3}
                        style={{ color: palette.text, fontSize: block.size === 's' ? 12 : block.size === 'l' ? 20 : 14, textAlign: block.align === 'center' ? 'center' : 'auto', paddingVertical: 2 }}
                    >
                        {block.text}
                    </Text>
                );
            case 'clock': {
                const timeText = now.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
                // "Sat, Dec 19" on narrow sizes, as AiWidgetRenderer.shortDatePattern.
                const dateText = now.toLocaleDateString(lang, isNarrow(layoutSize)
                    ? { weekday: 'short', day: 'numeric', month: 'short' }
                    : { weekday: 'long', day: 'numeric', month: 'long' });
                if (tiny) {
                    // 2x1: with a task under it, the date alone; else a smaller time.
                    return planned.length > 1
                        ? <Text key={block.id} style={{ color: palette.secondary, fontSize: 17 }} numberOfLines={1}>{dateText}</Text>
                        : (
                            <View key={block.id}>
                                {block.show !== 'date' && <Text style={{ color: palette.text, fontSize: 30, fontWeight: '300' }} numberOfLines={1} adjustsFontSizeToFit>{timeText}</Text>}
                                {block.show !== 'time' && <Text style={{ color: palette.secondary, fontSize: block.show === 'date' ? 20 : 14 }} numberOfLines={1}>{dateText}</Text>}
                            </View>
                        );
                }
                // 2x2 and tall: a smaller time with a half-size AM/PM, always one line (as AiWidgetRenderer).
                const narrow = isNarrow(layoutSize);
                const clockSize = narrow ? NARROW_CLOCK_SP : styles.clock.fontSize;
                const parts = narrow ? splitDayPeriod(timeText) : null;
                const period = { fontSize: Math.round(clockSize * DAY_PERIOD_RATIO) };
                return (
                    <View key={block.id} style={styles.blockGap}>
                        {block.show !== 'date' && (
                            <Text
                                style={[styles.clock, narrow ? { fontSize: clockSize, lineHeight: Math.round(clockSize * 1.15) } : null, { color: palette.text }]}
                                numberOfLines={1}
                                adjustsFontSizeToFit
                            >
                                {parts ? (
                                    <>
                                        {!!parts.before && <Text style={period}>{parts.before}</Text>}
                                        {parts.time}
                                        {!!parts.after && <Text style={period}>{parts.after}</Text>}
                                    </>
                                ) : timeText}
                            </Text>
                        )}
                        {block.show !== 'time' && <Text style={{ color: palette.secondary, fontSize: block.show === 'date' ? 22 : 14 }} numberOfLines={1}>{dateText}</Text>}
                    </View>
                );
            }
            case 'countdown': {
                const days = countdownDays(block, now);
                const today = block.mode === 'until' && days === 0;
                const unit = t('widgets.native.days', { count: days, defaultValue: 'days' });
                if (tiny) return tinyValue(block.id, today ? t('widgets.native.today', 'Today') : days, today ? block.label : countdownCaption(unit, block.label, true));
                return (
                    <View key={block.id} style={styles.blockGap}>
                        <Text style={[bigStyle, { color: palette.accent }]}>{today ? t('widgets.native.today', 'Today') : days}</Text>
                        <Text style={{ color: palette.secondary, fontSize: 13 }} numberOfLines={2}>
                            {today ? block.label : countdownCaption(unit, block.label, true)}
                        </Text>
                    </View>
                );
            }
            case 'counter': {
                const value = inPeriod(block) ? stateNumber(block, 'v') : 0;
                // 2x1: "1 / 8" over its label, + beside it.
                if (tiny) return tinyValue(block.id, block.goal ? `${value} / ${block.goal}` : value, (block.unit ? countdownCaption(block.unit, block.label ?? '') : block.label) ?? '', 'add');
                const middle = (
                    <View style={{ flex: stacked ? undefined : 1, alignItems: 'center' }}>
                        <Text style={[styles.counter, { color: palette.accent }]}>{block.goal ? `${value} / ${block.goal}` : value}</Text>
                        <Text style={{ color: palette.secondary, fontSize: 13, textAlign: 'center' }} numberOfLines={stacked ? 2 : 1}>{block.unit ? countdownCaption(block.unit, block.label ?? '') : block.label}</Text>
                        {!!block.goal && (
                            <View style={[styles.progressTrack, { backgroundColor: `${palette.accent}33`, alignSelf: 'stretch' }]}>
                                <View style={{ height: 4, borderRadius: 2, backgroundColor: palette.accent, width: `${Math.min(100, Math.max(0, (value / block.goal) * 100))}%` }} />
                            </View>
                        )}
                    </View>
                );
                // 2x2 (same as the home screen): number and label across, - and + below.
                if (stacked) {
                    return (
                        <View key={block.id} style={[styles.blockGap, { flex: 1, justifyContent: 'center' }]}>
                            {middle}
                            <View style={[styles.row, { justifyContent: 'space-between', marginTop: 6 }]}>
                                <View style={styles.circle}><MaterialIcons name="remove" size={20} color={palette.accent} /></View>
                                <View style={styles.circle}><MaterialIcons name="add" size={20} color={palette.accent} /></View>
                            </View>
                        </View>
                    );
                }
                return (
                    <View key={block.id} style={[styles.row, styles.blockGap, tiny ? { flex: 1 } : null]}>
                        <View style={styles.circle}><MaterialIcons name="remove" size={20} color={palette.accent} /></View>
                        <View style={{ flex: 1, alignItems: 'center' }}>
                            <Text style={[styles.counter, { color: palette.accent }]}>{block.goal ? `${value} / ${block.goal}` : value}</Text>
                            <Text style={{ color: palette.secondary, fontSize: 13 }} numberOfLines={1}>{block.unit ? countdownCaption(block.unit, block.label ?? '') : block.label}</Text>
                            {!!block.goal && (
                                <View style={[styles.progressTrack, { backgroundColor: `${palette.accent}33` }]}>
                                    <View style={{ height: 4, borderRadius: 2, backgroundColor: palette.accent, width: `${Math.min(100, Math.max(0, (value / block.goal) * 100))}%` }} />
                                </View>
                            )}
                        </View>
                        <View style={styles.circle}><MaterialIcons name="add" size={20} color={palette.accent} /></View>
                        {!tiny && <MaterialIcons name="refresh" size={16} color={palette.secondary} style={{ marginStart: 8 }} />}
                    </View>
                );
            }
            case 'checklist': {
                const mask = inPeriod(block) ? stateNumber(block, 'm') : 0;
                // Cut short: open items first, in their order.
                const indexes = block.items.map((_, index) => index);
                const shown = limit === undefined ? indexes
                    : [...indexes.filter(i => ((mask >> i) & 1) === 0), ...indexes.filter(i => ((mask >> i) & 1) === 1)].slice(0, limit).sort((a, b) => a - b);
                return (
                    <View key={block.id}>
                        {!!block.title && !tiny && <Text style={[styles.header, { color: palette.text }]} numberOfLines={1}>{block.title}</Text>}
                        {shown.map(index => block.items[index]).map((item, n) => {
                            const index = shown[n];
                            const done = ((mask >> index) & 1) === 1;
                            return (
                                <View key={index} style={[styles.row, styles.listRow]}>
                                    <MaterialIcons name={done ? 'check-box' : 'check-box-outline-blank'} size={20} color={palette.accent} />
                                    <Text style={{ color: done ? palette.secondary : palette.text, textDecorationLine: done ? 'line-through' : 'none', fontSize: 14, marginStart: 8, flex: 1 }} numberOfLines={1}>{item}</Text>
                                </View>
                            );
                        })}
                    </View>
                );
            }
            case 'quote':
                return (
                    <Text key={block.id} style={{ color: palette.text, fontSize: 15, fontStyle: 'italic', paddingVertical: 4 }} numberOfLines={4}>
                        {block.items[quoteIndex(block, now, stateNumber(block, 'q'))]}
                    </Text>
                );
            case 'buttons':
                return (
                    <View key={block.id} style={[styles.row, { paddingTop: 6 }]}>
                        {block.buttons.slice(0, tiny ? 2 : 4).map((button, index) => (
                            <View key={index} style={[styles.button, { backgroundColor: palette.buttonBg }]}>
                                <MaterialIcons name={ICONS[button.icon ?? 'note']} size={18} color={palette.buttonContent} />
                                {!!button.label && <Text style={{ color: palette.buttonContent, fontSize: 13, fontWeight: '700', marginStart: 6, flexShrink: 1 }} numberOfLines={1}>{button.label}</Text>}
                            </View>
                        ))}
                    </View>
                );
            case 'events':
            case 'agenda':
            case 'meetings':
            case 'notes':
            case 'tasks': {
                const data = snapshot?.blocks[block.id];
                if (!data || (!data.rows && block.type !== 'events') || data.locked) {
                    return (
                        <Text key={block.id} style={{ color: palette.secondary, fontSize: 12, paddingVertical: 2 }}>
                            {data?.locked ? t('widgets.native.countsOnly', 'Titles are hidden while the app lock is on') : t('widgets.native.openApp', 'Open Vaulto to show your notes')}
                        </Text>
                    );
                }
                // The phone calendar as the widget reads it; without access, sample rows greyed.
                const withEvents = block.type === 'events' || (block.type === 'agenda' && block.events);
                if (block.type === 'events' && block.range === 'next') {
                    const next = calendar.find(event => !event.allDay) ?? calendar[0];
                    const until = next ? untilOf(next) : '—';
                    const at = next && !next.allDay ? timeOf(next.begin) : '';
                    const caption = next ? [at !== until ? at : '', next.title].filter(Boolean).join(' · ') : t('widgets.native.noEvents', 'No meetings ahead');
                    if (tiny) return tinyValue(block.id, until, caption);
                    return (
                        <View key={block.id} style={[styles.blockGap, sample ? styles.sample : null]}>
                            <Text style={[bigStyle, { color: palette.accent }]} numberOfLines={1}>{until}</Text>
                            <Text style={{ color: palette.secondary, fontSize: 13 }} numberOfLines={2}>{caption}</Text>
                        </View>
                    );
                }
                type Line = { key: string; text: string; time?: string; overdue?: boolean; task?: boolean; sub?: boolean; event?: boolean; at: number };
                const taskLines: Line[] = (block.type === 'events' ? [] : data.rows ?? []).map((row, index) => ({
                    key: `r${index}`, text: row.text, task: !!row.task, sub: row.sub, overdue: row.overdue, at: row.at ?? Infinity,
                    time: row.at !== undefined && (!row.allDay || row.overdue) ? (row.overdue ? '!' : timeOf(row.at)) : undefined,
                }));
                const eventLines: Line[] = withEvents ? calendar.map((event, index) => ({
                    key: `e${index}`, text: event.title, event: true, at: event.begin,
                    time: event.allDay ? t('widgets.native.allDay', 'All day') : timeOf(event.begin),
                })) : [];
                const rows = block.type === 'agenda'
                    ? [...taskLines, ...eventLines].sort((a, b) => Number(!!b.overdue) - Number(!!a.overdue) || a.at - b.at)
                    : [...eventLines, ...taskLines];
                if (!rows.length) {
                    const empty = block.type === 'tasks' ? t('widgets.native.noTasks', 'No open tasks')
                        : block.type === 'meetings' ? t('widgets.native.noMeetings', 'No meeting notes yet')
                        : block.type === 'agenda' ? t('widgets.native.noPlans', 'Nothing planned')
                        : block.type === 'events' ? t('widgets.native.noEvents', 'No meetings ahead')
                        : t('widgets.native.noNotes', 'No notes yet');
                    return <Text key={block.id} style={{ color: palette.secondary, fontSize: 14 }}>{empty}</Text>;
                }
                return (
                    <View key={block.id}>
                        {rows.slice(0, rowsLimit).map(row => (
                            <View key={row.key} style={[styles.row, styles.listRow, row.sub ? { paddingStart: 20 } : null, row.event && sample ? styles.sample : null]}>
                                <MaterialIcons name={row.event ? 'schedule' : row.task ? 'radio-button-unchecked' : 'description'} size={18} color={palette.accent} />
                                {!!row.time && (
                                    <Text style={{ color: row.overdue ? palette.accent : palette.text, fontSize: 13, fontWeight: '700', marginStart: 8 }}>{row.time}</Text>
                                )}
                                <Text style={{ color: palette.text, fontSize: 14, marginStart: 8, flex: 1 }} numberOfLines={1}>{row.text}</Text>
                            </View>
                        ))}
                    </View>
                );
            }
            case 'stat': {
                const value = snapshot?.blocks[block.id]?.value;
                if (tiny) return tinyValue(block.id, value ?? '—', block.label);
                return (
                    <View key={block.id} style={styles.blockGap}>
                        <Text style={[bigStyle, { color: palette.accent }]}>{value ?? '—'}</Text>
                        <Text style={{ color: palette.secondary, fontSize: 13 }} numberOfLines={2}>{block.label}</Text>
                    </View>
                );
            }
            case 'data': {
                const view = data?.blocks[block.id] as DataView | undefined;
                const label = block.place || block.label;
                if (!view || (!view.value && !view.rows)) {
                    const tried = view?.unavailable && view.triedAt
                        ? new Date(view.triedAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
                        : '';
                    if (!view?.unavailable) {
                        // Being asked for: placeholder bars, not words.
                        return (
                            <View key={block.id} style={styles.blockGap} accessibilityLabel={t('widgets.native.loading', 'Loading…')}>
                                <View style={[styles.skeleton, { width: '45%', height: 30, backgroundColor: palette.secondary }]} />
                                <View style={[styles.skeleton, { width: '70%', height: 12, marginTop: 8, backgroundColor: palette.secondary }]} />
                            </View>
                        );
                    }
                    return (
                        <View key={block.id} style={styles.blockGap}>
                            {!!label && <Text style={{ color: palette.text, fontSize: 16, fontWeight: '600' }} numberOfLines={2}>{label}</Text>}
                            <Text style={{ color: palette.secondary, fontSize: 13 }} numberOfLines={2}>
                                {view.missing
                                    ? t('widgets.native.dataMissing', 'Data not available')
                                    : [t('widgets.native.dataUnavailable', 'No data yet · updates while Vaulto is open'), tried].filter(Boolean).join(' · ')}
                            </Text>
                        </View>
                    );
                }
                const time = new Date(view.fetchedAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
                if (tiny && view.value) return tinyValue(block.id, view.value, view.caption || label || '');
                return (
                    <View key={block.id} style={styles.blockGap}>
                        {view.value ? (
                            <>
                                <Text style={[bigStyle, { color: palette.accent }]} numberOfLines={1}>{view.value}</Text>
                                {!!view.caption && <Text style={{ color: palette.secondary, fontSize: 13 }} numberOfLines={2}>{view.caption}</Text>}
                            </>
                        ) : !!view.caption && <Text style={[styles.header, { color: palette.text }]} numberOfLines={1}>{view.caption}</Text>}
                        {view.rows?.slice(0, limit ?? 5).map((row, index) => (
                            <View key={index} style={[styles.row, styles.listRow]}>
                                <MaterialIcons name="circle" size={8} color={palette.accent} style={{ marginHorizontal: 6 }} />
                                <Text style={{ color: palette.text, fontSize: 14, marginStart: 8, flex: 1 }} numberOfLines={1}>{row.text}</Text>
                            </View>
                        ))}
                        <Text style={{ color: palette.secondary, fontSize: 10, textAlign: 'right' }}>{[view.attribution, time].filter(Boolean).join(' · ')}</Text>
                    </View>
                );
            }
            default:
                return null;
        }
    };

    return (
        <View style={{ width: size.width * scale, height: size.height * scale }}>
            <View
                style={[styles.frame, {
                    width: size.width,
                    height: size.height,
                    backgroundColor: palette.bg,
                    ...(tiny ? { paddingTop: 6, paddingBottom: 6, justifyContent: 'center' as const } : null),

                    transform: scale !== 1 ? [{ scale }] : undefined,
                    // Scaled around the top-left corner.
                    marginStart: scale !== 1 ? -(size.width * (1 - scale)) / 2 : 0,
                    marginTop: scale !== 1 ? -(size.height * (1 - scale)) / 2 : 0,
                }]}
                accessible
                accessibilityLabel={widgetDisplayName(schema) || undefined}
            >
                {sparse && <View style={{ flex: 1 }} />}
                {planned.map((item, index) => (
                    <React.Fragment key={item.block.id}>
                        {buttonsLast && index === planned.length - 1 && <View style={{ flex: 1 }} />}
                        {renderBlock(item.block, item.limit)}
                    </React.Fragment>
                ))}
                {sparse && !buttonsLast && <View style={{ flex: 1 }} />}
            </View>
        </View>
    );
};

const styles = StyleSheet.create({
    frame: {
        borderRadius: 28,
        paddingHorizontal: 14,
        paddingTop: 12,
        paddingBottom: 10,
        overflow: 'hidden',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(128,128,128,0.3)',
    },
    header: { fontSize: 15, fontWeight: '700', paddingBottom: 4 },
    clock: { fontSize: 40, lineHeight: 46 },
    big: { fontSize: 34, lineHeight: 40, fontWeight: '700' },
    hero: { fontSize: 60, lineHeight: 68, fontWeight: '700' },
    skeleton: { borderRadius: 6, opacity: 0.25 },
    sample: { opacity: 0.45 },
    counter: { fontSize: 30, lineHeight: 36, fontWeight: '700' },
    tinyValue: { fontSize: 26, lineHeight: 32, fontWeight: '700' },
    row: { flexDirection: 'row', alignItems: 'center' },
    listRow: { minHeight: 30 },
    blockGap: { paddingTop: 2, paddingBottom: 4 },
    circle: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(128,128,128,0.15)' },
    progressTrack: { height: 4, borderRadius: 2, alignSelf: 'stretch', marginTop: 4, overflow: 'hidden' },
    button: { flex: 1, height: 44, marginHorizontal: 3, borderRadius: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
});
