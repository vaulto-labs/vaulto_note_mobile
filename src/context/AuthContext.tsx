import React, { createContext, useState, useEffect, ReactNode, useCallback, useRef } from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { clearSyncLockBannerDismissed, storage } from '../utils/storage';
import { authApi, UserProfile } from '../api/auth';
import { syncService } from '../services/SyncService';
import { migrateGuestData, wipeLocalDatabase } from '../services/DatabaseService';
import { finishForgettingMasterKey } from '../services/keyRemoval';
import { generateUUID } from '../utils/uuid';
import { noteLocalOwnerAdopted } from '../utils/localOwner';
import { getDeviceId, getPlatformName } from '../utils/deviceIdentity';
import { onUnauthorized } from '../utils/authEvents';
import { freshAccessToken, RESUME_REFRESH_MARGIN_MS } from '../api/tokenRefresh';
import { noteAccountPlan, noteAiTokensRemaining } from '../utils/aiLimitState';
import { guestSessionRetryDelay, registerGuestSessionStarter } from '../utils/guestSession';
import { warmUpGuestAttestation } from '../services/guestAttestation';
import { prefetchCloudAIProvider } from '../services/cloudAIConsent';
import { afterFirstScreen } from '../utils/firstScreen';
import { clearWidgetSnapshots } from '../widgets/widgetBridge';

interface AuthContextType {
    token: string | null;
    userId: string | null;
    user: UserProfile | null;
    isAuthenticated: boolean;
    isGuest: boolean;
    isLoading: boolean;
    signIn: (accessToken: string, refreshToken: string) => Promise<void>;
    /** keyLeftBehind: the notes are erased here, the phone's key store kept the encryption key. */
    signOut: (options?: { wipeLocal?: boolean; keepLocalNotes?: boolean }) => Promise<{ keyLeftBehind: boolean }>;
    refreshProfile: () => Promise<UserProfile | null>;
}

export const AuthContext = createContext<AuthContextType>({
    token: null,
    userId: null,
    user: null,
    isAuthenticated: false,
    isGuest: false,
    isLoading: true,
    signIn: async () => { },
    signOut: async () => ({ keyLeftBehind: false }),
    refreshProfile: async () => null,
});

/** The stored id stays the owner of the notes on this phone: "keep notes on this
 *  device" was chosen at sign-out, or the account's session only expired. */
const keepsLocalOwner = async (): Promise<boolean> => {
    if (await storage.getKeepLocalNotes()) return true;
    const [owner, userId] = await Promise.all([storage.getExpiredSessionOwner(), storage.getUserId()]);
    return !!owner && owner.localId === userId;
};

interface AuthProviderProps {
    children: ReactNode;
}

export const AuthProvider = ({ children }: AuthProviderProps) => {
    const [token, setToken] = useState<string | null>(null);
    const [, setRefreshToken] = useState<string | null>(null);
    const [userId, setUserId] = useState<string | null>(null);
    const [user, setUser] = useState<UserProfile | null>(null);
    const [isGuest, setIsGuest] = useState(false);
    const [isLoading, setIsLoading] = useState(true);
    const isRecreatingSessionRef = useRef(false);
    // The attempt on its way: a second caller (a recording waiting for its
    // first text, the network coming back) joins it instead of being turned away.
    const guestSessionAttemptRef = useRef<Promise<boolean> | null>(null);
    // Failed attempts in a row while online, and the timer of the next one.
    const guestFailuresRef = useRef(0);
    const guestRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const retryGuestSessionRef = useRef<() => void>(() => undefined);
    // Accounts signed in so far: a guest session asked for before a sign-in and
    // answered after it must not replace the account.
    const accountSignInsRef = useRef(0);

    const createGuestSession = useCallback((options?: { preserveLocalUserId?: boolean }): Promise<boolean> => {
        if (guestSessionAttemptRef.current) {
            console.log('[AuthContext] Guest session already on its way, joining it');
            return guestSessionAttemptRef.current;
        }
        const attempt = runGuestSession(options);
        guestSessionAttemptRef.current = attempt;
        void attempt.finally(() => {
            if (guestSessionAttemptRef.current === attempt) guestSessionAttemptRef.current = null;
        });
        return attempt;
    // runGuestSession only uses refs, setters and module functions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const runGuestSession = async (options?: { preserveLocalUserId?: boolean }): Promise<boolean> => {
        isRecreatingSessionRef.current = true;
        const signInsBefore = accountSignInsRef.current;
        if (guestRetryTimerRef.current) {
            clearTimeout(guestRetryTimerRef.current);
            guestRetryTimerRef.current = null;
        }
        try {
            const preserveLocalUserId = options?.preserveLocalUserId ?? false;
            const existingLocalUserId = await storage.getUserId();
            const shouldPreserveLocalUserId = preserveLocalUserId && !!existingLocalUserId;
            const deviceId = await getDeviceId();
            const platform = getPlatformName();
            console.log('[AuthContext] Creating guest session with deviceId:', deviceId);

            const guestData = await authApi.anonymousAuth(deviceId, platform);
            console.log('[AuthContext] Guest session created:', guestData.user_id);
            if (accountSignInsRef.current !== signInsBefore) {
                console.log('[AuthContext] An account signed in meanwhile, guest session dropped');
                return true;
            }

            await storage.setToken(guestData.access_token);
            // Notes written before the server answered (first launch offline, or
            // while Google Play was slow) live under a provisional local id:
            // they move to the guest, as a guest's notes move into an account.
            const provisionalUserId = await storage.getProvisionalUserId();
            const adoptProvisional = !!provisionalUserId
                && existingLocalUserId === provisionalUserId
                && provisionalUserId !== guestData.user_id;
            if (adoptProvisional) {
                // New writes go to the guest from now on, so none can land under
                // the old id after the move below (a shared recording saving
                // while the session arrives); reads fall back (getNoteById).
                noteLocalOwnerAdopted(provisionalUserId as string, guestData.user_id);
                await migrateGuestData(provisionalUserId as string, guestData.user_id);
            }
            if (!shouldPreserveLocalUserId || adoptProvisional) {
                await storage.setUserId(guestData.user_id);
            }
            if (provisionalUserId) await storage.setProvisionalUserId(null);

            // Build a UserProfile-like object from GuestProfile
            const legacyGuestData = guestData as unknown as {
                transcription_max_seconds?: number;
                transcription_used_seconds?: number;
            };
            const guestTotalSeconds =
                guestData.transcription_total_seconds
                ?? legacyGuestData.transcription_max_seconds
                ?? 1800;
            const guestTotalUsed =
                guestData.transcription_total_used_seconds
                ?? legacyGuestData.transcription_used_seconds
                ?? 0;
            const guestUser: UserProfile = {
                id: guestData.user_id,
                email: '',
                full_name: null,
                is_verified: guestData.is_verified,
                status: 'active',
                provider: 'anonymous',
                transcription_total_seconds: guestTotalSeconds,
                transcription_total_used_seconds: guestTotalUsed,
                transcription_remaining_seconds: guestData.transcription_remaining_seconds ?? guestTotalSeconds,
                has_llm_access: guestData.has_llm_access ?? true,
            };

            // A 401 can refresh the online guest without changing the owner
            // of an open local lecture. Persist that exact pair across restarts.
            if (shouldPreserveLocalUserId && !adoptProvisional && existingLocalUserId) {
                await storage.setExpiredSessionOwner(existingLocalUserId !== guestData.user_id
                    ? { localId: existingLocalUserId, guestId: guestData.user_id } : null);
            }
            await storage.setUserProfile(guestUser);

            setIsGuest(true);
            setUser(guestUser);
            if (!shouldPreserveLocalUserId || adoptProvisional) {
                setUserId(guestData.user_id);
            }
            setToken(guestData.access_token);
            if (adoptProvisional) {
                // A save already in flight under the old id lands just after the
                // move: move once more, so nothing is left behind.
                setTimeout(() => {
                    void migrateGuestData(provisionalUserId as string, guestData.user_id);
                }, 3000);
            }
            guestFailuresRef.current = 0;
            return true;
        } catch (err) {
            console.error('[AuthContext] Failed to create guest session', err);
            // App will still work locally, just without trial tracking. Online
            // (a server hiccup, a timeout) it tries again on its own, soon at
            // first, then rarer: the first recording should find a session.
            // Not after a refusal (e.g. 429 too many new guests from this network).
            const status = (err as { response?: { status?: number } } | null)?.response?.status;
            guestFailuresRef.current += 1;
            const retryable = !status || status === 408 || status >= 500;
            const delay = retryable ? guestSessionRetryDelay(guestFailuresRef.current) : null;
            if (delay !== null) {
                guestRetryTimerRef.current = setTimeout(() => {
                    guestRetryTimerRef.current = null;
                    retryGuestSessionRef.current();
                }, delay);
            }
            return false;
        } finally {
            isRecreatingSessionRef.current = false;
        }
    };

    // The profile's usage figures tell up front whether the AI allowance is used
    // up, so AI actions open the limit sheet at once instead of after a request.
    useEffect(() => {
        if (!user || isGuest || user.provider === 'anonymous') return;
        noteAccountPlan(user.plan);
        // Pro has no monthly AI cap to read from these figures.
        if (user.is_pro || (user.plan || '').trim().toLowerCase() === 'pro') return;
        noteAiTokensRemaining(user.llm_remaining_tokens, user.current_usage_period_end_at ?? null);
    }, [user, isGuest]);

    // No session yet (first launch offline, or the server was unreachable):
    // try again when the network comes back or the app returns to the front,
    // not only at the next launch. Until then notes save under the local id.
    const tokenRef = useRef(token);
    tokenRef.current = token;
    useEffect(() => {
        // Resolves true once there is a session (made now, or already there).
        const ensureSession = async (): Promise<boolean> => {
            if (await storage.getToken()) return true;
            warmUpGuestAttestation();
            return createGuestSession({ preserveLocalUserId: await keepsLocalOwner() });
        };
        const retry = () => {
            if (tokenRef.current || isRecreatingSessionRef.current) return;
            void ensureSession();
        };
        retryGuestSessionRef.current = () => {
            if (tokenRef.current) return;
            void (async () => {
                // Offline: the network coming back tries again (below).
                const net = await NetInfo.fetch().catch(() => null);
                if (net && (net.isConnected === false || net.isInternetReachable === false)) return;
                retry();
            })();
        };
        // A recording finished before the session arrived waits for this one.
        const unregisterStarter = registerGuestSessionStarter(ensureSession);
        let wasConnected: boolean | null = null;
        const unsubscribeNet = NetInfo.addEventListener((state) => {
            const connected = state.isConnected !== false && state.isInternetReachable !== false;
            if (connected && wasConnected === false) {
                guestFailuresRef.current = 0;
                retry();
                // Asked ahead, so the first recording does not wait for it.
                prefetchCloudAIProvider();
            }
            wasConnected = connected;
        });
        const appStateSub = AppState.addEventListener('change', (next) => {
            if (next !== 'active') return;
            retry();
            // Back after a while (access tokens live 30 minutes): renew an expiring
            // token now, before sync, usage and encryption checks all go out with
            // it and fail with 401. Shares the single in-flight refresh; a guest
            // (no refresh token) or a failure leaves the usual 401 path in charge.
            void freshAccessToken(RESUME_REFRESH_MARGIN_MS).catch(() => undefined);
        });
        return () => {
            unregisterStarter();
            unsubscribeNet();
            appStateSub.remove();
            if (guestRetryTimerRef.current) clearTimeout(guestRetryTimerRef.current);
            guestRetryTimerRef.current = null;
        };
    }, [createGuestSession]);

    // Subscribe to 401 unauthorized events
    useEffect(() => {
        const unsubscribe = onUnauthorized.subscribe(() => {
            const handleUnauthorized = async () => {
                console.log('[AuthContext] Received unauthorized event, recreating guest session...');
                const previousUserId = await storage.getUserId();
                // Written down before the server is asked: when that fails, the
                // retry or the next launch must still show these notes.
                if (previousUserId) await storage.setExpiredSessionOwner({ localId: previousUserId, guestId: '' });
                setUserId(previousUserId ?? null);
                setToken(null);
                setUser(null);
                setIsGuest(false);
                syncService.setAuthenticated(false);
                await createGuestSession({ preserveLocalUserId: true });
            };
            void handleUnauthorized();
        });
        return unsubscribe;
    }, [createGuestSession]);

    useEffect(() => {
        // Which AI the server uses, asked at launch so the first recording does
        // not wait for it after "Stop" (cached; a failure is asked again later).
        // Once the list is on screen: the launch's own requests go first.
        const cancelPrefetch = afterFirstScreen(prefetchCloudAIProvider, 1000);
        const cancelKeyRemoval = afterFirstScreen(() => {
            finishForgettingMasterKey().catch((error) => console.warn('[AuthContext] The key of an erased account is still here:', error));
        }, 2000);
        const loadSession = async () => {
            console.log('[AuthContext] Loading session...');
            // A move into the account that failed or was cut off at sign-in.
            const pendingMove = await storage.getPendingNotesMove();
            if (pendingMove && await migrateGuestData(pendingMove.from, pendingMove.to)) {
                await storage.setPendingNotesMove(null);
            }
            // Read at once (two of them from the keystore): the first screen waits for these.
            const [storedToken, storedRefreshToken, storedUserId, storedProfile, keepLocalNotes, writtenOwner, provisionalId] = await Promise.all([
                storage.getToken(),
                storage.getRefreshToken(),
                storage.getUserId(),
                storage.getUserProfile(),
                storage.getKeepLocalNotes(),
                storage.getExpiredSessionOwner(),
                storage.getProvisionalUserId(),
            ]);
            const isProvisional = !!storedUserId && storedUserId === provisionalId;
            let expiredOwner = writtenOwner;
            // Versions up to 1.0.133 did not write down whose notes an expired
            // session left here, and a guest session can be cut off before it does:
            // another id stored beside a guest is that owner. Replacing the id
            // with the guest's hid all of the notes.
            const noteExpiredOwner = async (guestId: string) => {
                if (!storedUserId || storedUserId === guestId || keepLocalNotes || isProvisional
                    || (expiredOwner?.localId === storedUserId && expiredOwner.guestId === guestId)) return;
                expiredOwner = { localId: storedUserId, guestId };
                await storage.setExpiredSessionOwner(expiredOwner)
                    .catch((error) => console.warn('[AuthContext] The owner of the notes is not written down:', error));
            };
            const ownsLocalNotes = (profile: UserProfile) => profile.provider === 'anonymous' && !!storedUserId
                && (keepLocalNotes || (expiredOwner?.localId === storedUserId && expiredOwner.guestId === profile.id));

            if (storedToken && storedProfile) {
                console.log('[AuthContext] cached profile found, loading immediately...');
                setToken(storedToken);
                if (storedRefreshToken) {
                    setRefreshToken(storedRefreshToken);
                }
                if (storedProfile.provider === 'anonymous') await noteExpiredOwner(storedProfile.id);
                const preserveLocalUserId = ownsLocalNotes(storedProfile);
                setUserId(preserveLocalUserId ? storedUserId : storedProfile.id);
                setUser(storedProfile);
                setIsGuest(!storedProfile.is_verified && storedProfile.provider === 'anonymous');

                // IMPORTANT: Unblock UI immediately
                setIsLoading(false);

                // Refresh in background
                try {
                    console.log('[AuthContext] Refreshing profile in background...');
                    const profile = await authApi.getProfile();
                    setUser(profile);
                    setIsGuest(!profile.is_verified && profile.provider === 'anonymous');
                    if (profile.provider === 'anonymous') await noteExpiredOwner(profile.id);
                    const preserveOnRefresh = ownsLocalNotes(profile);
                    if (preserveOnRefresh) {
                        setUserId(storedUserId);
                    } else {
                        setUserId(profile.id);
                        await storage.setUserId(profile.id);
                    }
                    await storage.setUserProfile(profile);
                    // The second argument requests a migration. A guest refresh
                    // must never move an account's notes into the guest profile.
                    await syncService.setCurrentUser(preserveOnRefresh ? storedUserId : profile.id,
                        profile.provider === 'anonymous' ? null : storedUserId);
                    console.log('[AuthContext] Profile refreshed:', profile.id);
                } catch (err: any) {
                    if (err?.response?.status === 401) {
                        console.log('[AuthContext] Background refresh unauthorized (401) - session likely expired');
                    } else {
                        console.error('[AuthContext] Background profile refresh failed', err);
                    }
                    // If refresh fails (e.g. offline), we are still good with cached data
                }
            } else if (storedToken) {
                // Fallback for migration or cleared cache
                console.log('[AuthContext] Token found but no profile, loading from network...');
                setToken(storedToken);
                if (storedRefreshToken) {
                    setRefreshToken(storedRefreshToken);
                }
                // Unblock UI immediately; profile can load in background (may fail offline)
                setIsLoading(false);
                try {
                    const profile = await authApi.getProfile();
                    if (profile.provider === 'anonymous') await noteExpiredOwner(profile.id);
                    const localId = ownsLocalNotes(profile) ? storedUserId! : profile.id;
                    if (isProvisional && profile.provider === 'anonymous' && localId !== storedUserId) {
                        // The first guest session was cut off before it took the notes
                        // over (runGuestSession). Written down: a failed move is tried
                        // again at the next launch.
                        noteLocalOwnerAdopted(storedUserId, localId);
                        await storage.setPendingNotesMove({ from: storedUserId, to: localId });
                        if (await migrateGuestData(storedUserId, localId)) await storage.setPendingNotesMove(null);
                    }
                    setUserId(localId);
                    setUser(profile);
                    setIsGuest(!profile.is_verified && profile.provider === 'anonymous');
                    await storage.setUserId(localId);
                    await storage.setUserProfile(profile);
                    await syncService.setCurrentUser(localId, profile.provider === 'anonymous' ? null : storedUserId);
                    console.log('[AuthContext] Profile loaded:', profile.id, 'isGuest:', !profile.is_verified);
                } catch (err: any) {
                    const status = err?.response?.status;
                    if (status === 401) {
                        console.error('[AuthContext] Profile unauthorized, creating guest session', err);
                        if (storedUserId) await storage.setExpiredSessionOwner({ localId: storedUserId, guestId: '' });
                        setUserId(storedUserId ?? null);
                        // Don't block UI on guest session creation (may fail offline)
                        void createGuestSession({ preserveLocalUserId: !!storedUserId });
                    } else {
                        console.error('[AuthContext] Failed to load profile (keeping existing token state)', err);
                        if (storedUserId) {
                            setUserId(storedUserId);
                            await syncService.setCurrentUser(storedUserId, storedUserId);
                        } else {
                            setUserId(null);
                        }
                        setIsGuest(false);
                    }
                }
            } else {
                console.log('[AuthContext] No token, creating guest session');
                // Signing out removes the profile: a session that expired left it.
                if (storedProfile && expiredOwner?.localId !== storedUserId) await noteExpiredOwner('');
                if (storedUserId) {
                    // Kept notes, or a provisional id from an earlier launch that
                    // never reached the server: notes stay where they are.
                    // So do those of a session that expired and got no guest yet.
                    setUserId(keepLocalNotes || expiredOwner?.localId === storedUserId
                        || isProvisional ? storedUserId : null);
                } else {
                    // First launch: notes must save at once, before (or without)
                    // the server; the guest session adopts them when it arrives.
                    const provisionalUserId = await generateUUID();
                    await storage.setProvisionalUserId(provisionalUserId);
                    await storage.setUserId(provisionalUserId);
                    setUserId(provisionalUserId);
                }
                setIsLoading(false);
                // Google Play's token provider is prepared while the first
                // request is on the wire, not after the server asks for it.
                warmUpGuestAttestation();
                // Don't block UI on guest session creation (may fail offline)
                void createGuestSession({
                    preserveLocalUserId: keepLocalNotes || (!!storedUserId && expiredOwner?.localId === storedUserId),
                });
            }
        };
        loadSession();
        return () => {
            cancelPrefetch();
            cancelKeyRemoval();
        };
    }, []);

    const signIn = async (newAccessToken: string, newRefreshToken: string) => {
        console.log('[AuthContext] Signing in with verified account...');
        await storage.setToken(newAccessToken);
        await storage.setRefreshToken(newRefreshToken);

        try {
            const profile = await authApi.getProfile(newAccessToken);
            const previousUserId = await storage.getUserId();
            const previousProfile = await storage.getUserProfile();
            // Only a real guest's notes move into the account. After "keep notes on
            // this device" the stored id still belongs to the signed-out account
            // (the guest profile has another id): those notes must not move into
            // whichever account signs in next.
            // Notes written before any guest session existed (offline, a slow or
            // refused guest sign-up) are under the provisional id: nobody else's,
            // and nothing would ever look there again.
            const provisionalUserId = await storage.getProvisionalUserId();
            const isProvisional = !!previousUserId && previousUserId === provisionalUserId;
            const migrateFrom = previousUserId && previousUserId !== profile.id && (isProvisional || (
                previousProfile?.provider === 'anonymous'
                && previousProfile.id === previousUserId
            )) ? previousUserId : null;
            accountSignInsRef.current += 1;
            // Again: a guest session that arrived while the profile was loading
            // has put its own token here.
            await storage.setToken(newAccessToken);
            await storage.setRefreshToken(newRefreshToken);
            // Written down before the ids change: a failed or interrupted move
            // is finished at the next launch (loadSession).
            if (migrateFrom) {
                await storage.setPendingNotesMove({ from: migrateFrom, to: profile.id });
                // A save still holding the provisional id lands in the account.
                if (isProvisional) noteLocalOwnerAdopted(migrateFrom, profile.id);
            }
            await storage.setUserId(profile.id);
            await storage.setUserProfile(profile);
            await storage.setExpiredSessionOwner(null);
            // Back in: a key left from the last sign-out is this account's again.
            if (await storage.getMasterKeyToForget() === profile.id) await storage.setMasterKeyToForget(null);
            // All at once: nothing may see "signed in" with the guest's id.
            setToken(newAccessToken);
            setRefreshToken(newRefreshToken);
            setIsGuest(false);
            setUserId(profile.id);
            setUser(profile);
            // Let automatic end-to-end setup run before the first upload.
            if (!(await storage.getAutoEncryptionOptOut(profile.id))) {
                syncService.holdForEncryptionSetup();
            }
            await syncService.setCurrentUser(profile.id, migrateFrom);
            // Once more: a save that landed during the move, or a move that failed.
            if (migrateFrom && await migrateGuestData(migrateFrom, profile.id)) {
                await storage.setPendingNotesMove(null);
                if (isProvisional) await storage.setProvisionalUserId(null);
            }
            if (previousUserId && previousUserId !== profile.id) {
                console.log('[AuthContext] Switched user from guest to verified');
            }
        } catch (err) {
            console.error('[AuthContext] Failed to fetch profile after sign-in', err);
            // Nothing was signed out by the person: the notes on this phone stay
            // listed under their id, with the key that reads them (a signed-out
            // account's key must not go because the network did).
            await signOut({ keepLocalNotes: true, wipeLocal: false });
            throw err;
        }
    };

    const signOut = async (options?: { wipeLocal?: boolean; keepLocalNotes?: boolean }): Promise<{ keyLeftBehind: boolean }> => {
        const keepLocalNotes = options?.keepLocalNotes ?? false;
        const shouldWipeLocal = !keepLocalNotes && (options?.wipeLocal ?? true);
        const previousUserId = userId;
        console.log('[AuthContext] Signing out, reverting to guest...');
        // Drain sync before changing credentials or deleting local rows. Keep
        // the current key available until encrypted trash/audio are cleaned up.
        // Note titles on home-screen widgets go with the account (the widgets stay, showing "open Vaulto").
        await clearWidgetSnapshots();
        syncService.setAuthenticated(false);
        await syncService.setCurrentUser(null);
        if (shouldWipeLocal && previousUserId) {
            try {
                // Persist this before deletion, so even an interrupted sign-out
                // downloads all server notes on the next sign-in.
                await syncService.clearLocalSyncCursor(previousUserId);
                await wipeLocalDatabase(previousUserId);
            } catch (error) {
                await syncService.setCurrentUser(previousUserId);
                syncService.setAuthenticated(!!token && !isGuest);
                throw error;
            }
        }
        // "Keep on Device" includes the key needed to read those notes (and
        // their versions/trash). It stays in SecureStore, scoped to this user,
        // and goes only with the data it opens.
        let keyLeftBehind = false;
        if (previousUserId && shouldWipeLocal) {
            // Tried again without a word; the person hears of it only if that fails too.
            // Written down first: closed in the middle, the next launch finishes it.
            await storage.setMasterKeyToForget(previousUserId);
            keyLeftBehind = !await storage.forgetMasterKey(previousUserId);
            if (!keyLeftBehind) await storage.setMasterKeyToForget(null);
        }
        if (previousUserId) {
            await clearSyncLockBannerDismissed(previousUserId);
        }
        await storage.removeToken();
        await storage.removeRefreshToken();
        // A fresh provisional id, so notes save at once even if the new guest
        // session is slow or offline (it adopts them when it arrives).
        const provisionalUserId = keepLocalNotes ? null : await generateUUID();
        if (provisionalUserId) {
            await storage.setProvisionalUserId(provisionalUserId);
            await storage.setUserId(provisionalUserId);
        }
        await storage.removeUserProfile();
        setToken(null);
        setRefreshToken(null);
        if (provisionalUserId) {
            setUserId(provisionalUserId);
        }
        setUser(null);
        setIsGuest(false);
        await storage.setKeepLocalNotes(keepLocalNotes);
        await storage.setExpiredSessionOwner(null);
        // A guest id comes back on this phone: later notes under it are the guest's.
        await storage.setPendingNotesMove(null);
        await syncService.setCurrentUser(null);

        // Re-create guest session
        await createGuestSession({ preserveLocalUserId: keepLocalNotes });
        setIsLoading(false);
        return { keyLeftBehind };
    };

    const refreshInFlight = useRef<Promise<UserProfile | null> | null>(null);

    const refreshProfile = useCallback(async () => {
        if (!token) return null;
        if (refreshInFlight.current) return refreshInFlight.current;

        refreshInFlight.current = (async () => {
            try {
                const profile = await authApi.getProfile();
                setUser(profile);
                await storage.setUserProfile(profile);
                setIsGuest(!profile.is_verified && profile.provider === 'anonymous');
                return profile;
            } catch (err) {
                // An expired guest token answers 401 and is renewed right after:
                // expected, so not an error (a red LogBox in dev builds).
                const status = (err as { response?: { status?: number }; status?: number } | null)?.response?.status
                    ?? (err as { status?: number } | null)?.status;
                if (status === 401) {
                    console.log('[AuthContext] Profile refresh needs a new session (401)');
                } else {
                    console.warn('[AuthContext] Failed to refresh profile', err);
                }
                return null;
            } finally {
                refreshInFlight.current = null;
            }
        })();

        return refreshInFlight.current;
    }, [token]);

    return (
        <AuthContext.Provider
            value={{
                token,
                userId,
                user,
                isAuthenticated: !!token && !isGuest,
                isGuest,
                isLoading,
                signIn,
                signOut,
                refreshProfile,
            }}
        >
            {children}
        </AuthContext.Provider>
    );
};
