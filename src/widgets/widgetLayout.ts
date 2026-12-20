/**
 * What a widget shows at each size. One widget fits every size it is placed or
 * resized to: the smallest shows its main thing (one number, the next item, the
 * main button), bigger ones add rows. Mirrored by AiWidgetLayout.kt, which the
 * home screen uses; pinned by tests/widgetSchema.test.cjs. Pure.
 */
import { blockWeight, type WidgetBlock, type WidgetSchema } from './widgetSchema';

/** Sizes offered in the launcher's widget list and in the app's preview. */
export const LAYOUT_SIZES = ['tiny', 'small', 'medium', 'large'] as const;
/** "tall" is a 2-column widget stretched high: narrow like small, rows like large. */
export type LayoutSize = typeof LAYOUT_SIZES[number] | 'tall';

/** Cells of each size in the launcher's list (columns x rows). */
export const LAYOUT_CELLS: Record<typeof LAYOUT_SIZES[number], string> = {
    tiny: '2×1', small: '2×2', medium: '4×2', large: '4×4',
};

/** Rows (in blockWeight units) each size holds. */
export const LAYOUT_CAPACITY: Record<LayoutSize, number> = { tiny: 1, small: 4, medium: 5, tall: 9, large: 11 };

/** Narrow sizes stack what wider ones put side by side. */
export const isNarrow = (size: LayoutSize) => size === 'tiny' || size === 'small' || size === 'tall';

/**
 * The size class for the room a widget has, in dp. 2 cells are ~110-170 dp
 * wide, 4 cells 240 dp or more; one row of cells can be up to ~145 dp high
 * (seen: 2×1 at 145×131 dp), two rows are more than 150 dp. A narrow widget
 * lower than 150 dp is the mini one; a wide one only below 100 dp.
 * Same as AiWidgetLayout.sizeFor and its SIZES.
 */
export const layoutSizeFor = (widthDp: number, heightDp: number): LayoutSize => {
    const wide = widthDp >= 240;
    if (heightDp > 0 && heightDp < (wide ? 100 : 150)) return 'tiny';
    const high = heightDp >= 240;
    if (wide) return high ? 'large' : 'medium';
    return high ? 'tall' : 'small';
};

export type PlannedBlock = {
    block: WidgetBlock;
    /** Fewer rows than the block asks for (lists, checklists, multi-value data). */
    limit?: number;
};

type ListShape = { overhead: number; rows: number };

/** Blocks that are lists: rows that can be cut, plus what stays above them. */
export const listShape = (block: WidgetBlock): ListShape | null => {
    switch (block.type) {
        case 'notes':
        case 'tasks':
            return { overhead: 0, rows: block.limit };
        case 'agenda':
            return { overhead: 1, rows: block.limit };
        case 'events':
            return block.range === 'next' ? null : { overhead: 1, rows: block.limit };
        case 'meetings':
            return { overhead: block.actions ? 3 : 0, rows: block.limit };
        case 'checklist':
            return { overhead: block.title ? 1 : 0, rows: block.items.length };
        case 'data': {
            if (block.source === 'news') return { overhead: 1, rows: block.limit ?? 3 };
            const count = block.symbols?.length ?? block.ids?.length ?? 1;
            return count > 1 ? { overhead: 1, rows: count } : null;
        }
        default:
            return null;
    }
};

/** The one block a 2x1 widget shows: the AI's first compact choice, else the first that is not a title. */
export const heroBlock = (schema: WidgetSchema): WidgetBlock => {
    const byId = new Map(schema.blocks.map(block => [block.id, block]));
    const chosen = (schema.compact ?? []).map(id => byId.get(id)).find((block): block is WidgetBlock => !!block && block.type !== 'header');
    if (chosen) return chosen;
    return schema.blocks.find(block => block.type !== 'header' && block.type !== 'buttons')
        ?? schema.blocks.find(block => block.type !== 'header')
        ?? schema.blocks[0];
};

/**
 * The blocks shown at `size`, in the widget's order. Buttons (the main action)
 * are kept first when there is room for anything else, then the main block
 * (heroBlock); lists are shortened
 * rather than dropped; what does not fit is left out. Small sizes follow the
 * AI's `compact` choice when there is one.
 */
export const planBlocks = (schema: WidgetSchema, size: LayoutSize): PlannedBlock[] => {
    if (!schema.blocks.length) return [];
    if (size === 'tiny') {
        const hero = heroBlock(schema);
        // A date ("My day") keeps the first row of the list after it. Mirrors AiWidgetLayout.tinyPlan.
        if (hero.type === 'clock') {
            const list = schema.blocks.find(block => block.type === 'agenda' || block.type === 'tasks' || block.type === 'notes');
            if (list) return [{ block: hero }, { block: list, limit: 1 }];
        }
        return [listShape(hero) ? { block: hero, limit: 1 } : { block: hero }];
    }
    const compact = size === 'small' && schema.compact?.length
        ? schema.compact.map(id => schema.blocks.find(block => block.id === id)).filter((block): block is WidgetBlock => !!block)
        : null;
    // A title stays with the compact choice only if the AI listed it.
    const candidates = compact ?? schema.blocks;
    let room = LAYOUT_CAPACITY[size];
    const chosen = new Map<string, PlannedBlock>();

    const buttons = candidates.find(block => block.type === 'buttons');
    if (buttons && room >= 3 && candidates.length > 1) {
        chosen.set(buttons.id, { block: buttons });
        room -= blockWeight(buttons);
    }
    const take = (block: WidgetBlock) => {
        if (chosen.has(block.id)) return;
        const weight = blockWeight(block);
        if (weight <= room) {
            chosen.set(block.id, { block });
            room -= weight;
            return;
        }
        const shape = listShape(block);
        if (shape && room >= shape.overhead + 1) {
            const limit = Math.min(shape.rows, room - shape.overhead);
            chosen.set(block.id, { block, limit });
            room -= shape.overhead + limit;
        }
    };
    // The main thing next, then the rest in order (a title gives way to it).
    const hero = compact ? compact.find(block => block.type !== 'header' && block.type !== 'buttons') : heroBlock(schema);
    if (hero) take(hero);
    candidates.forEach(take);
    if (!chosen.size) {
        const hero = heroBlock(schema);
        return [listShape(hero) ? { block: hero, limit: 1 } : { block: hero }];
    }
    return candidates.filter(block => chosen.has(block.id)).map(block => chosen.get(block.id)!);
};

/** Rows the plan fills; `drawn` gives the rows a list really has (two tasks of a list of eight). */
export const usedRows = (planned: PlannedBlock[], drawn?: (block: WidgetBlock) => number | undefined): number =>
    planned.reduce((sum, item) => sum + (drawn?.(item.block) ?? (item.limit !== undefined
        ? (listShape(item.block)?.overhead ?? 0) + item.limit
        : blockWeight(item.block))), 0);

/**
 * Little to show for the room (one rate on a 4×4, two tasks in a tall one):
 * drawn centred instead of stuck to the top above an empty area. Mirrored by
 * AiWidgetLayout.isSparse.
 */
export const isSparse = (planned: PlannedBlock[], size: LayoutSize, drawn?: (block: WidgetBlock) => number | undefined): boolean => {
    if (size === 'tiny' || !planned.length) return false;
    return usedRows(planned, drawn) * 3 <= LAYOUT_CAPACITY[size] * 2;
};

/** So little that a lone number is drawn large. Mirrored by AiWidgetLayout.isLone. */
export const isLone = (planned: PlannedBlock[], size: LayoutSize): boolean =>
    size !== 'tiny' && planned.length > 0 && usedRows(planned) * 3 <= LAYOUT_CAPACITY[size];

/** Time on a 2x2 or tall widget, in sp: "12:45 PM" at the usual 40 wraps there. Same as AiWidgetRenderer. */
export const NARROW_CLOCK_SP = 34;
/** The AM/PM mark next to that time, as a share of its size (AiWidgetRenderer.DAY_PERIOD_RATIO). */
export const DAY_PERIOD_RATIO = 0.5;

/**
 * A formatted time split into the digits and the AM/PM mark ("12:45 PM",
 * "오후 12:45", "下午12:45"), so the mark can be drawn smaller and the time
 * stays on one line. A 24-hour time has no mark: `before` and `after` are empty.
 */
export const splitDayPeriod = (time: string): { before: string; time: string; after: string } => {
    const suffix = /^(.*\d)(\s*[^\d\s][^\d]*)$/u.exec(time);
    if (suffix) return { before: '', time: suffix[1], after: suffix[2] };
    const prefix = /^([^\d]*[^\d\s]\s*)(\d.*)$/u.exec(time);
    if (prefix) return { before: prefix[1], time: prefix[2], after: '' };
    return { before: '', time, after: '' };
};
