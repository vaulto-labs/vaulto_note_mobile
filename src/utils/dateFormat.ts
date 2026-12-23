/**
 * Dates in the app's language, not the device's: a Russian screen on an
 * English phone says "1 декабря", not "12/1/2026". Pure, so tests can load it.
 */
export const formatAppDate = (
    value: string | number | Date | null | undefined,
    language: string | undefined,
    now: Date = new Date(),
): string => {
    if (value === null || value === undefined || value === '') return '';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long' };
    // The year only when it is not this one.
    if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric';
    try {
        return date.toLocaleDateString(language || undefined, options);
    } catch {
        return date.toLocaleDateString(undefined, options);
    }
};

/** formatAppDate with the time of day: "23 December, 10:14", "23 декабря, 10:14". */
export const formatAppDateTime = (
    value: string | number | Date | null | undefined,
    language: string | undefined,
    now: Date = new Date(),
): string => {
    const day = formatAppDate(value, language, now);
    if (!day) return '';
    const date = value instanceof Date ? value : new Date(value as string | number);
    const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };
    let time: string;
    try {
        time = date.toLocaleTimeString(language || undefined, options);
    } catch {
        time = date.toLocaleTimeString(undefined, options);
    }
    return `${day}, ${time}`;
};
