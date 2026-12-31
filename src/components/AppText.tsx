import React from 'react';
import { Text as NativeText, type TextProps } from 'react-native';
import { TEXT_MAX_SCALE } from '../utils/textScale';

/** Text that follows the system's text size up to where the layout still holds. */
export const Text = (props: TextProps & { ref?: React.Ref<NativeText> }) => (
    <NativeText maxFontSizeMultiplier={TEXT_MAX_SCALE} {...props} />
);
