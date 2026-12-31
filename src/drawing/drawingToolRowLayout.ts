/**
 * Sizes of the drawing editor's tool row (see DrawingEditor styles): 40dp tool
 * buttons, 36dp size and swatch buttons, dividers of a hairline plus 6dp on each
 * side, 2dp gaps between children and 8dp padding on each side.
 */
export const TOOL_ROW_TOOL = 40;
export const TOOL_ROW_OPTION = 36;
export const TOOL_ROW_DIVIDER = 1 + 2 * 6;
export const TOOL_ROW_GAP = 2;
export const TOOL_ROW_PADDING = 8;

/** Pens, Text, Eraser and Lasso; then, after a divider, the Shapes switch. */
const TOOLS = 8;
/** Five thicknesses; five swatches and the Palette button. */
const SIZES = 5;
const COLORS = 5 + 1;

/** Width of a row of these children: the buttons, the dividers and a gap between each pair. */
const rowWidth = (tools: number, options: number, dividers: number): number => {
    const children = tools + options + dividers;
    return 2 * TOOL_ROW_PADDING + tools * TOOL_ROW_TOOL + options * TOOL_ROW_OPTION
        + dividers * TOOL_ROW_DIVIDER + Math.max(0, children - 1) * TOOL_ROW_GAP;
};

/** The tools (pens … Lasso | Shapes) alone. */
export const TOOLS_ROW_WIDTH = rowWidth(TOOLS + 1, 0, 1);
/** The pen's options (thicknesses | swatches, Palette) alone: the widest options a tool has. */
export const OPTIONS_ROW_WIDTH = rowWidth(0, SIZES + COLORS, 1);
/** Tools and options in one row, as a pen shows them (the widest state). */
export const SINGLE_ROW_WIDTH = rowWidth(TOOLS + 1, SIZES + COLORS, 3);

export interface DrawingToolRowInput {
    /** Room the row has: window width minus the side insets. */
    width: number;
    /** The smaller side of the window is at least 600dp. */
    tablet: boolean;
}

/**
 * The tool row needs ~855dp. A tablet narrower than that (600–850dp portrait)
 * cut the palette off at the edge, and nothing showed the row scrolls: there it
 * splits into the tools and, under them, the active tool's options, both always
 * whole. Phones have a shorter row of their own (phoneSwatchCount). Depends
 * only on the window, never on the tool in hand, so the bar does not jump.
 */
export const drawingToolRowLayout = ({ width, tablet }: DrawingToolRowInput): { twoRows: boolean } => ({
    twoRows: tablet && width < SINGLE_ROW_WIDTH,
});

/** Pen, Eraser, Lasso, Text; then, after a divider, the swatches and the Palette button. */
const PHONE_TOOLS = 4;

/** Swatches a phone's row has room for next to its tools and the Palette, so nothing is cut off. */
export const phoneSwatchCount = (width: number): number => {
    for (let count = COLORS - 1; count > 2; count -= 1) {
        if (rowWidth(PHONE_TOOLS, count + 1, 1) <= width) return count;
    }
    return 2;
};

export const phoneRowWidth = (swatches: number): number => rowWidth(PHONE_TOOLS, swatches + 1, 1);
