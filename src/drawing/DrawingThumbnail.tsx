import React, { useEffect, useMemo, useState } from 'react';
import { LayoutChangeEvent, StyleSheet, View } from 'react-native';
import { createStyles } from '../theme/createStyles';
import { SvgXml } from 'react-native-svg';
import { colors, isDarkScheme } from '../theme/colors';
import { darkDrawingSvg } from './drawingFormat';
import { isFirstScreenReady, onFirstScreenReady } from '../utils/firstScreen';

/** Height of a thumbnail in a note card: tall drawings show their top part. */
const MAX_HEIGHT = 140;
const MIN_HEIGHT = 56;

/**
 * The width thumbnails get in the notes grid, worked out from the grid by the
 * list (all cards in it are as wide). Used for the first render, so a card with
 * a drawing has its final height in the frame that shows it; measured before,
 * the card first came out short and then grew, moving the cards under it.
 */
let widthHint = 0;
export const setDrawingThumbnailWidthHint = (width: number): void => {
    widthHint = Math.max(0, Math.round(width));
};

/** Width / height of the picture, from its viewBox. */
const aspectOf = (svg: string): number => {
    const match = /viewBox='([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)'/.exec(svg);
    const width = match ? Number(match[3]) : 0;
    const height = match ? Number(match[4]) : 0;
    return width > 0 && height > 0 ? width / height : 2;
};

/**
 * Colour of a sheet that has its own (class='vp'): the fill of its first sheet
 * rect, so the frame around a narrower picture and the frame shown before the
 * picture renders are the paper itself, never a white bar or flash.
 */
const paperColorOf = (svg: string): string | null => {
    if (!svg.includes("class='vp'")) {
        return null;
    }
    const match = /<rect [^>]*fill='(#[0-9A-Fa-f]{6})'/.exec(svg);
    return match ? match[1] : null;
};

/**
 * A drawing as a small picture in the notes list, so a handwritten note shows
 * what is on it. On the theme paper in dark mode its colours are inverted, as
 * the canvas shows it (highlighters keep theirs); a sheet with its own colour
 * keeps it. The pencil grain filter is left out (the SVG renderer here does not
 * support it; the ink shows plain).
 */
export const DrawingThumbnail = React.memo(({ svg }: { svg: string }) => {
    const invert = isDarkScheme() && !svg.includes("class='vp'");
    const paperColor = useMemo(() => paperColorOf(svg), [svg]);
    const aspect = useMemo(() => aspectOf(svg), [svg]);
    const [width, setWidth] = useState(widthHint);
    // The picture waits for the first frame without the splash: parsing and
    // drawing SVG held up the frame that replaces it. The sheet is laid out
    // at its final size (and paper colour) from the start, so nothing moves
    // when the picture comes in.
    const [pictureAllowed, setPictureAllowed] = useState(isFirstScreenReady);
    useEffect(() => {
        if (pictureAllowed) return undefined;
        return onFirstScreenReady(() => setPictureAllowed(true));
    }, [pictureAllowed]);
    const xml = useMemo(() => {
        if (!pictureAllowed) return '';
        const plain = svg.replace(/<filter\b.*?<\/filter>/g, '').replace(/ filter='url\(#g\)'/g, '');
        return invert ? darkDrawingSvg(plain) : plain;
    }, [svg, invert, pictureAllowed]);
    const natural = width ? width / aspect : MIN_HEIGHT;
    const height = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, natural)));
    const onLayout = (event: LayoutChangeEvent) => {
        const measured = Math.round(event.nativeEvent.layout.width);
        // A pixel of rounding against the hint is not worth a second layout.
        setWidth((current) => (Math.abs(current - measured) >= 2 ? measured : current));
    };
    return (
        <View style={[styles.sheet, invert && styles.sheetDark, !!paperColor && { backgroundColor: paperColor }, { height }]} onLayout={onLayout}>
            {width > 0 && pictureAllowed && (
                <SvgXml
                    xml={xml}
                    width={width}
                    height={height}
                    // Much taller than the card allows (pages): fill the width and show the top.
                    preserveAspectRatio={natural > MAX_HEIGHT * 2 ? 'xMidYMin slice' : 'xMidYMid meet'}
                />
            )}
        </View>
    );
});
DrawingThumbnail.displayName = 'DrawingThumbnail';

// Theme-aware: the dark sheet follows the colour scheme active at render time.
const styles = createStyles(() => ({
    sheet: {
        marginTop: 6,
        borderRadius: 10,
        overflow: 'hidden',
        backgroundColor: '#FFFFFF',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.border,
    },
    sheetDark: { backgroundColor: colors.background },
}));
