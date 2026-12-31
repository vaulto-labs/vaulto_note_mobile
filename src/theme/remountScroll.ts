// Keeps a screen's scroll position when it is mounted anew as the color scheme
// changes (AppNavigator) (no React Native imports, so it can be unit
// tested in Node).
//
// Navigation keeps its stack across that remount (see RootNavigator), so the
// screen comes back with the same route key. A fresh visit to the screen gets a
// new route key and therefore opens at the top, as before.

export type ScrollMemory = { routeKey: string; y: number };

/** What to remember from a scroll event. */
export const rememberScroll = (routeKey: string, y: number): ScrollMemory => ({
    routeKey,
    y: Number.isFinite(y) ? Math.max(0, y) : 0,
});

/**
 * The offset to restore when the screen mounts, or null to open at the top:
 * only for the same navigation entry (a remount, not a new visit).
 */
export const offsetToRestore = (memory: ScrollMemory | null, routeKey: string | undefined): number | null => {
    if (!memory || !routeKey || memory.routeKey !== routeKey) return null;
    return memory.y > 0 ? memory.y : null;
};

/** The restore is done once the view has actually reached the offset. */
export const restoreReached = (target: number, y: number): boolean => Math.abs(y - target) < 1;
