import { storage } from '../utils/storage';
import { onUnauthorized } from '../utils/authEvents';
import { createGuestRenewal } from '../utils/guestRenewal';
import { getDeviceId, getPlatformName } from '../utils/deviceIdentity';

/** A guest session: anonymous profile and no refresh token (accounts always have one). */
export const isGuestSession = async (): Promise<boolean> => {
    if (await storage.getRefreshToken()) return false;
    const profile = await storage.getUserProfile();
    return profile?.provider === 'anonymous';
};

/**
 * Renews a guest's access token in place (same device key, same guest), shared
 * by every request path. Loaded lazily (api/tokenRefresh renewGuestToken), so
 * the API clients do not pull the sign-in code in at start.
 */
export const renewGuestSession = createGuestRenewal({
    isGuest: isGuestSession,
    currentUserId: async () => (await storage.getUserProfile())?.id ?? null,
    signInAgain: async () => {
        const { authApi } = await import('./auth');
        return authApi.anonymousAuth(await getDeviceId(), getPlatformName());
    },
    saveToken: (accessToken) => storage.setToken(accessToken),
    onOtherUser: async () => {
        console.warn('[guestSession] The server answered with another user; starting the guest session again');
        await storage.removeToken();
        onUnauthorized.emit();
    },
});
