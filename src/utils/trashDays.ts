/**
 * Days a note has left in the trash, counted in calendar days on this phone.
 * A note deleted yesterday has one day less than one deleted today (the old
 * whole-24-hours count showed "Deleted Dec 18 · 30 days left" on Dec 19).
 * 0 means it is erased later today.
 */
export const trashDaysLeft = (deletedAt: string | number | Date, retentionDays: number, now: Date = new Date()): number => {
    const deleted = new Date(deletedAt);
    if (Number.isNaN(deleted.getTime())) return retentionDays;
    const eraseDay = new Date(deleted.getFullYear(), deleted.getMonth(), deleted.getDate() + retentionDays);
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    // Rounded: a daylight-saving change makes a calendar day 23 or 25 hours.
    const left = Math.round((eraseDay.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));
    return Math.max(0, Math.min(retentionDays, left));
};
