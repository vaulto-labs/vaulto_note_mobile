/**
 * Plaintexts of note texts already decrypted by an earlier read of the notes.
 *
 * The notes are read in full many times after a launch (the list, the first
 * sync, its follow-up, widgets, the sync status), and every read decrypted all
 * of them again: 1-2 s of the JS thread each on a slow phone, right when the
 * list had just appeared. A stored text never changes in place: an edit writes
 * a new ciphertext with a fresh random nonce and a new authentication tag, so
 * the same ciphertext always decrypts to the same plaintext and the answer can
 * be kept.
 *
 * Kept by nonce + tag + length (not the whole ciphertext, which can be
 * megabytes), only for the formats with both. A text that failed its
 * authentication (damaged or foreign) is remembered as failed too, so it is
 * not tried again on every read; "locked" (no key yet) is never remembered.
 * Everything is forgotten when the scope changes: another owner, another
 * master key (including none: locked again, signed out) or crypto mode.
 */

const PREFIXES = ['v3m.', 'v3d.', 'v3.', 'v2m.', 'v2d.', 'v2.'];
/** Hex characters of the AES-GCM / Poly1305 tag at the end of a text. */
const TAG_HEX = 32;

/** Plaintext characters kept at most; past this the cache starts over. */
export const READ_CACHE_MAX_CHARS = 8 * 1024 * 1024;
/** Entries kept at most; past this the cache starts over. */
export const READ_CACHE_MAX_ENTRIES = 20000;

/** The key a text is kept under, or null for texts not kept (plaintext, unknown format). */
export const readCacheKeyOf = (text: string): string | null => {
    if (!text) return null;
    const prefix = PREFIXES.find((candidate) => text.startsWith(candidate));
    if (!prefix) return null;
    const nonceEnd = text.indexOf('.', prefix.length);
    if (nonceEnd <= prefix.length || text.length - nonceEnd - 1 < TAG_HEX) return null;
    return `${text.length}:${text.slice(0, nonceEnd)}:${text.slice(text.length - TAG_HEX)}`;
};

/** Failures that will not go away with the same key: worth remembering. */
export const isPermanentDecryptFailure = (error: unknown): boolean => {
    const message = String((error as { message?: unknown } | null)?.message ?? '').toLowerCase();
    return message.includes('invalid tag')
        || message.includes('ghash tag')
        || message.includes('invalid ciphertext');
};

export type ReadCacheScope = { owner: string; masterKey: unknown; mode: unknown };

type Entry = { plain: string } | { error: unknown };

export class ReadTextCache {
    private entries = new Map<string, Entry>();
    private chars = 0;
    private scope: ReadCacheScope | null = null;
    private scopeGeneration = 0;

    /** Starts over if anything that decides the answers changed since the last call. */
    useScope(scope: ReadCacheScope): void {
        const previous = this.scope;
        if (!previous
            || previous.owner !== scope.owner
            || previous.masterKey !== scope.masterKey
            || previous.mode !== scope.mode) {
            this.clear();
            this.scopeGeneration++;
        }
        this.scope = { ...scope };
    }

    clear(): void {
        this.entries.clear();
        this.chars = 0;
    }

    /**
     * Changes whenever the scope does: an answer worked out under an older
     * scope (the key went away meanwhile) is not kept (see remember).
     */
    get generation(): number {
        return this.scopeGeneration;
    }

    get size(): number {
        return this.entries.size;
    }

    /** undefined: not known; { plain } or { error } as the earlier decryption ended. */
    lookup(text: string): Entry | undefined {
        const key = readCacheKeyOf(text);
        return key === null ? undefined : this.entries.get(key);
    }

    remember(text: string, plain: string, generation = this.scopeGeneration): void {
        if (generation !== this.scopeGeneration) return;
        const key = readCacheKeyOf(text);
        if (key === null || this.entries.has(key)) return;
        this.makeRoom(plain.length);
        this.entries.set(key, { plain });
        this.chars += plain.length;
    }

    rememberFailure(text: string, error: unknown, generation = this.scopeGeneration): void {
        if (generation !== this.scopeGeneration || !isPermanentDecryptFailure(error)) return;
        const key = readCacheKeyOf(text);
        if (key === null || this.entries.has(key)) return;
        this.makeRoom(0);
        this.entries.set(key, { error });
    }

    private makeRoom(chars: number): void {
        if (this.entries.size + 1 > READ_CACHE_MAX_ENTRIES || this.chars + chars > READ_CACHE_MAX_CHARS) {
            this.clear();
        }
    }
}

/**
 * decrypt() in front of the cache: a known text is answered (or rejected) at
 * once, an unknown one is decrypted and the outcome kept. The caller sets the
 * scope (useScope) right before.
 */
export const cachedDecrypt = async (
    cache: ReadTextCache,
    text: string,
    decrypt: (text: string) => Promise<string>,
): Promise<string> => {
    const known = cache.lookup(text);
    if (known) {
        if ('plain' in known) return known.plain;
        throw known.error;
    }
    const generation = cache.generation;
    try {
        const plain = await decrypt(text);
        cache.remember(text, plain, generation);
        return plain;
    } catch (error) {
        cache.rememberFailure(text, error, generation);
        throw error;
    }
};
