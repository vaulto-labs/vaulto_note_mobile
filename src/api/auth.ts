import authClient from './authClient';
import client from './client';
import { AUTH_AUDIENCE } from '../utils/env';
import axios from 'axios';
import { API_URL } from '../utils/env';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { integrityChallengeOf } from '../utils/guestIntegrity';
import { installRequestDeadline } from '../utils/requestDeadline';
import {
    guestSignupCooldownUntil,
    GuestSignupsCoolingDownError,
    isGuestSignupCoolingDown,
} from '../utils/guestSignupCooldown';

/** Until when (ms since epoch) no new guest is asked for after a 429 (utils/guestSignupCooldown). */
// The profile right after sign-in, with the new token (not the stored one the
// client would attach): bounded like every other request.
const PROFILE_TIMEOUT_MS = 30000;
const profileHttp = installRequestDeadline(axios.create());

const GUEST_SIGNUP_COOLDOWN_KEY = 'vaulto_guest_signup_cooldown_until_v1';

export interface AuthTokens {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
}

export interface LoginResult {
    needs_legal_acceptance: boolean;
    legal_token?: string | null;
    access_token?: string | null;
    refresh_token?: string | null;
    token_type?: string;
    expires_in?: number | null;
}

export interface UserProfile {
    id: string;
    email: string;
    full_name?: string | null;
    is_verified: boolean;
    status: string;
    provider: string;
    plan?: string;
    is_pro?: boolean;
    subscription_next_refill_at?: string | null;
    transcription_total_seconds: number;
    transcription_total_used_seconds: number;
    transcription_remaining_seconds: number;
    transcription_trial_total_seconds?: number;
    transcription_trial_used_seconds?: number;
    transcription_trial_remaining_seconds?: number;
    transcription_subscription_max_seconds?: number;
    transcription_subscription_used_seconds?: number;
    transcription_subscription_remaining_seconds?: number;
    has_llm_access: boolean;
    llm_max_tokens?: number;
    llm_used_tokens?: number;
    llm_remaining_tokens?: number;
    current_usage_period_start_at?: string | null;
    current_usage_period_end_at?: string | null;
    subscription_plan_code?: string | null;
    subscription_expires_at?: string | null;
    /** Pro granted by the server for a few days, without a store purchase. */
    is_pro_trial?: boolean;
    /** The account may still start that trial (once; never for guests or past subscribers). */
    pro_trial_available?: boolean;
    pro_trial_days?: number;
    pro_trial_minutes?: number;
}

export interface GuestProfile {
    access_token: string;
    expires_in: number;
    user_id: string;
    is_verified: boolean;
    transcription_total_seconds: number;
    transcription_total_used_seconds: number;
    transcription_remaining_seconds: number;
    has_llm_access: boolean;
    /** Play Integrity verdict when this call created the guest (verified | unverified | error). */
    integrity?: string | null;
    /** Cloud AI answers left without an account, and the longest text for them (services/guestAiTrial). */
    guest_ai_calls_left?: number | null;
    guest_ai_max_chars?: number | null;
}

export interface GoogleAuthInit {
    authorization_url: string;
    state: string;
    code_verifier: string;
}

/** "1.0.125 (125)", or undefined when the native module is unavailable (tests, web). */
const appVersion = (): string | undefined => {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const Application = require('expo-application') as typeof import('expo-application');
        const version = Application.nativeApplicationVersion;
        if (!version) return undefined;
        const build = Application.nativeBuildVersion;
        return build ? `${version} (${build})` : version;
    } catch {
        return undefined;
    }
};

const requestAnonymousSession = async (deviceKey: string, platform: string): Promise<GuestProfile> => {
    // Anonymous sessions are owned by gateway domain service.
    const { canAttestGuest, attestGuest } = await import('../services/guestAttestation');
    const body = {
        device_key: deviceKey,
        platform: platform,
        // Which release a device runs: without it the server cannot tell
        // whether a release helped (devices.app_version was empty for all).
        app_version: appVersion(),
        integrity_capable: canAttestGuest,
    };
    try {
        const response = await client.post('/auth/anonymous', body);
        return response.data;
    } catch (error) {
        // A device the server has not seen yet may first have to be confirmed
        // with Google Play (428 + challenge). Whatever Play answers, the second
        // call goes through: the server decides what the guest gets.
        const challenge = integrityChallengeOf(error);
        if (!challenge) throw error;
        const attestation = await attestGuest(challenge, deviceKey);
        const response = await client.post('/auth/anonymous', { ...body, ...attestation });
        return response.data;
    }
};

export const authApi = {
    register: async (params: { email: string; password: string; fullName?: string | null; termsAccepted?: boolean }): Promise<UserProfile> => {
        const response = await authClient.post('/auth/register', {
            email: params.email,
            password: params.password,
            full_name: params.fullName,
            terms_accepted: params.termsAccepted ?? false,
        });
        return response.data;
    },

    login: async (email: string, password: string): Promise<LoginResult> => {
        const response = await authClient.post('/auth/login', {
            email,
            password,
            audience: AUTH_AUDIENCE,
        });
        return response.data;
    },

    confirmEmail: async (token: string): Promise<UserProfile> => {
        const response = await authClient.post('/auth/confirm', { token });
        return response.data;
    },

    getProfile: async (accessToken?: string): Promise<UserProfile> => {
        if (accessToken) {
            const response = await profileHttp.get(`${API_URL}/usage/me`, {
                timeout: PROFILE_TIMEOUT_MS,
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                },
            });
            return response.data;
        }

        const response = await client.get('/usage/me');
        return response.data;
    },

    checkVerificationStatus: async (email: string): Promise<UserProfile> => {
        const response = await authClient.get('/auth/status', { params: { email } });
        return response.data;
    },

    initGoogleLogin: async (): Promise<GoogleAuthInit> => {
        const response = await authClient.get('/auth/google/login');
        return response.data;
    },

    completeGoogleLogin: async (params: { code: string; state: string; code_verifier?: string }): Promise<LoginResult> => {
        const queryParams: Record<string, string> = {
            code: params.code,
            state: params.state,
            audience: AUTH_AUDIENCE,
        };
        if (params.code_verifier) {
            queryParams.code_verifier = params.code_verifier;
        }

        const response = await authClient.get('/auth/google/callback', {
            params: queryParams,
        });
        return response.data;
    },

    completeAppleLogin: async (code: string, nonce: string, fullName: string | null): Promise<LoginResult> => {
        const response = await authClient.post('/auth/apple/login', { code, nonce, full_name: fullName });
        return response.data;
    },

    acceptLegal: async (legalToken: string): Promise<AuthTokens> => {
        const response = await authClient.post('/auth/legal/accept', {
            legal_token: legalToken,
            audience: AUTH_AUDIENCE,
        });
        return response.data;
    },

    anonymousAuth: async (deviceKey: string, platform: string): Promise<GuestProfile> => {
        // After "too many new guests from this network" (429) the server is not
        // asked again for a while: every return to the app used to ask.
        const pausedUntil = await AsyncStorage.getItem(GUEST_SIGNUP_COOLDOWN_KEY).catch(() => null);
        if (isGuestSignupCoolingDown(pausedUntil, Date.now())) {
            console.log('[auth] New guests refused recently; not asking again until', new Date(Number(pausedUntil)).toISOString());
            throw new GuestSignupsCoolingDownError();
        }
        try {
            const profile = await requestAnonymousSession(deviceKey, platform);
            await import('../services/guestAiTrial')
                .then(({ noteGuestSession }) => noteGuestSession(profile))
                .catch(() => undefined);
            if (pausedUntil) await AsyncStorage.removeItem(GUEST_SIGNUP_COOLDOWN_KEY).catch(() => undefined);
            return profile;
        } catch (error) {
            const until = guestSignupCooldownUntil(error, Date.now());
            if (until !== null) {
                await AsyncStorage.setItem(GUEST_SIGNUP_COOLDOWN_KEY, String(until)).catch(() => undefined);
            }
            throw error;
        }
    },

    requestPasswordReset: async (email: string): Promise<void> => {
        await authClient.post('/auth/password-reset/request', { email });
    },

    confirmPasswordReset: async (token: string, newPassword: string): Promise<void> => {
        await authClient.post('/auth/password-reset/confirm', {
            token,
            new_password: newPassword,
        });
    },

    generateMagicLink: async (): Promise<{ url: string; token: string }> => {
        const response = await authClient.post<{ url: string; token: string }>('/auth/magic-link');
        return response.data;
    },

    /**
     * Permanently deletes the signed-in account on the server: synced notes,
     * recordings, encryption keys, usage history and the sign-in identity.
     * Idempotent; a 503 means a step did not finish and the call can be retried.
     */
    deleteAccount: async (): Promise<void> => {
        // Purging a large audio archive can take longer than the default timeout.
        await client.delete('/account', { data: { confirm: 'DELETE' }, timeout: 90000 });
    },
};
