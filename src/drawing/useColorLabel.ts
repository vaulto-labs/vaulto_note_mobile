import { useTranslation } from 'react-i18next';
import { colorNameParts } from './colorName';

/** "Dark blue" rather than "#3949AB" for screen readers. */
export const useColorLabel = () => {
    const { t } = useTranslation();
    return (value: string): string => {
        const parts = colorNameParts(value);
        if (!parts) return value;
        const name = t(`drawing.color.names.${parts.family}`, parts.family);
        return parts.shade ? t(`drawing.color.${parts.shade}`, { color: name, defaultValue: `${parts.shade} ${name}` }) : name;
    };
};
