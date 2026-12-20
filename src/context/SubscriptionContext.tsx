import React, { createContext, useContext, useEffect, useState, useRef } from 'react';
import { Platform } from 'react-native';
import Purchases, { PurchasesPackage, CustomerInfo, LOG_LEVEL } from 'react-native-purchases';
import { subscriptionApi, SubscriptionPlan } from '../api/subscription';
import { ErrorModal } from '../components/ErrorModal';
import { SuccessModal } from '../components/SuccessModal';
import { useAuth } from '../hooks/useAuth';
import { colors } from '../theme/colors';
import i18n from 'i18next';
import { formatAppDate } from '../utils/dateFormat';
import { getProTrialState, ProTrialState } from '../utils/proTrial';
import { getErrorMessage, isNetworkError } from '../utils/errorMessage';
import { afterFirstScreen } from '../utils/firstScreen';

/** The store is set up this long after the list is on screen. */
const STORE_SETUP_AFTER_SCREEN_MS = 1500;

// Android emulators can use Test Store; iOS development uses Apple's sandbox
// with the same App Store products as release builds.
const DEV_TEST_STORE_KEY = __DEV__ && Platform.OS === 'android'
    ? process.env.EXPO_PUBLIC_REVENUECAT_TEST_KEY : undefined;
const API_KEYS = {
    apple: DEV_TEST_STORE_KEY || process.env.EXPO_PUBLIC_REVENUECAT_APPLE_KEY || 'appl_placeholder',
    google: DEV_TEST_STORE_KEY || process.env.EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY || 'goog_placeholder',
};

export interface MergedPackage {
    identifier: string;
    product: PurchasesPackage['product'];
    rcPackage: PurchasesPackage;
    backendPlan?: SubscriptionPlan;
}

export interface SubscriptionStatus {
    isActive: boolean;
    entitlementId: string | null;
    productIdentifier: string | null;
    planCode: string | null;
    billingPeriod: string | null;
    expiresAt: string | null;
    willRenew: boolean;
    store: string | null;
    managementURL: string | null;
}

interface SubscriptionContextType {
    isPro: boolean;
    subscriptionStatus: SubscriptionStatus | null;
    packages: MergedPackage[];
    purchasePackage: (pack: MergedPackage) => Promise<boolean>;
    restorePurchases: () => Promise<void>;
    /** Re-fetches store offerings, e.g. from the paywall after a failed load. */
    reloadOfferings: () => Promise<void>;
    isLoading: boolean;
    /** The server-granted Pro trial (no card): offer, running state and days left. */
    proTrial: ProTrialState;
    /** Starts the one-time trial; true once Pro is on. Shows its own success/error sheet. */
    startProTrial: () => Promise<boolean>;
    isStartingProTrial: boolean;
}

const SubscriptionContext = createContext<SubscriptionContextType | undefined>(undefined);

const normalizeProductId = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');

const productMatches = (source: string, target: string) => {
    const sourceNormalized = source.trim().toLowerCase();
    const targetNormalized = target.trim().toLowerCase();
    if (!sourceNormalized || !targetNormalized) return false;
    if (sourceNormalized === targetNormalized) return true;
    return normalizeProductId(sourceNormalized) === normalizeProductId(targetNormalized);
};

const findPlanByProductId = (productIdentifier: string | null, plans: SubscriptionPlan[]) => {
    if (!productIdentifier) return undefined;
    return plans.find((plan) => {
        if (!plan.product_id) return false;
        return productMatches(productIdentifier, plan.product_id);
    });
};

const getFirstEntitlement = (source: any): any | null => {
    if (!source || typeof source !== 'object') return null;
    const firstKey = Object.keys(source)[0];
    if (!firstKey) return null;
    return source[firstKey] ?? null;
};

// Store errors arrive in the store SDK's language (often English): the user gets
// a translated sentence, or the translated "no connection" text when offline.
const storeErrorText = (lead: string, error: unknown): string => {
    console.warn('[Subscription] Store error:', getErrorMessage(error, 'unknown'));
    return isNetworkError(error) ? getErrorMessage(error, lead) : lead;
};

const wait = (ms: number) => new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
});

const shouldIgnoreRevenueCatLog = (message: string) => {
    const normalized = String(message || '').toUpperCase();
    return (
        normalized.includes('USER_CANCELED') ||
        normalized.includes('PURCHASECANCELLEDERROR') ||
        normalized.includes('PURCHASE WAS CANCELLED')
    );
};

export const SubscriptionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [isPro, setIsPro] = useState(false);
    const [subscriptionStatus, setSubscriptionStatus] = useState<SubscriptionStatus | null>(null);
    const [packages, setPackages] = useState<MergedPackage[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<{ title?: string; message: string; iconName?: string; iconColor?: string } | null>(null);

    const [isStartingProTrial, setIsStartingProTrial] = useState(false);
    const startingProTrialRef = useRef(false);

    const { userId, user, refreshProfile, isAuthenticated, isGuest } = useAuth();
    const isConfigured = useRef(false);
    // Set once the store is configured, so the account is identified to it then
    // (it is configured after the launch, when the account is usually known).
    const [storeConfigured, setStoreConfigured] = useState(false);
    const identifiedRef = useRef(false);
    // The store is set up after the launch (below): by then the account is known.
    const userIdRef = useRef(userId);
    userIdRef.current = userId;
    // Set up once, after the launch or at the first store action, whichever comes first.
    const storeInitRef = useRef<Promise<void> | null>(null);
    const initStoreRef = useRef<() => Promise<void>>(async () => undefined);
    const ensureStore = (): Promise<void> => {
        storeInitRef.current ??= initStoreRef.current();
        return storeInitRef.current;
    };
    const plansRef = useRef<SubscriptionPlan[]>([]);
    const customerInfoRef = useRef<CustomerInfo | null>(null);
    const backendProRef = useRef(false);

    const hasBackendProInfo = (currentUser: typeof user) =>
        !!currentUser && (
            typeof (currentUser as any).is_pro === 'boolean' ||
            typeof (currentUser as any).plan === 'string'
        );

    const isBackendPro = (currentUser: typeof user) =>
        !!currentUser && (() => {
            const normalizedPlan = typeof (currentUser as any).plan === 'string'
                ? (currentUser as any).plan.trim().toLowerCase()
                : '';

            return (
                (currentUser as any).is_pro === true ||
                normalizedPlan === 'pro'
            );
        })();

    const buildSubscriptionStatus = (
        customerInfo: CustomerInfo,
        currentPlans: SubscriptionPlan[]
    ): SubscriptionStatus => {
        const entitlements = (customerInfo as any)?.entitlements;
        const activeEntitlement = entitlements?.active?.pro ?? getFirstEntitlement(entitlements?.active);
        const knownEntitlement = activeEntitlement ?? entitlements?.all?.pro ?? getFirstEntitlement(entitlements?.all);
        const activeSubscriptions = Array.isArray((customerInfo as any)?.activeSubscriptions)
            ? (customerInfo as any).activeSubscriptions
            : [];
        const fallbackProductId = activeSubscriptions.length > 0 ? activeSubscriptions[0] : null;
        const productIdentifier: string | null = knownEntitlement?.productIdentifier ?? fallbackProductId ?? null;
        const matchedPlan = findPlanByProductId(productIdentifier, currentPlans);
        const hasActiveEntitlement = !!activeEntitlement || activeSubscriptions.length > 0;

        return {
            isActive: hasActiveEntitlement,
            entitlementId: knownEntitlement?.identifier ?? null,
            productIdentifier,
            planCode: matchedPlan?.plan_code ?? null,
            billingPeriod: matchedPlan?.billing_period ?? null,
            expiresAt: knownEntitlement?.expirationDate ?? null,
            willRenew: !!knownEntitlement?.willRenew,
            store: knownEntitlement?.store ?? null,
            managementURL: (customerInfo as any)?.managementURL ?? null,
        };
    };

    const checkSubscriptionStatus = (
        customerInfo: CustomerInfo,
        currentPlans: SubscriptionPlan[] = plansRef.current
    ) => {
        customerInfoRef.current = customerInfo;
        const status = buildSubscriptionStatus(customerInfo, currentPlans);
        // Source of truth for feature unlock is backend user plan/is_pro.
        // RevenueCat here is used for purchase metadata and product mapping.
        const effectiveIsActive = backendProRef.current;
        const effectiveStatus = {
            ...status,
            isActive: effectiveIsActive,
            planCode: effectiveIsActive ? (status.planCode || 'pro') : status.planCode,
        };
        setSubscriptionStatus(effectiveStatus);
        setIsPro(effectiveIsActive);
        return effectiveStatus;
    };

    const refreshBackendStatusWithRetry = async (
        maxAttempts = 5,
        delayMs = 1200,
        // After a store purchase or restore: the server-granted trial is already Pro,
        // so only the paid plan replacing it confirms the purchase.
        requirePaid = false
    ) => {
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            if (attempt > 0) {
                await wait(delayMs);
            }

            const refreshedProfile = await refreshProfile();
            if (!refreshedProfile) {
                continue;
            }

            backendProRef.current = isBackendPro(refreshedProfile);
            if (customerInfoRef.current) {
                checkSubscriptionStatus(customerInfoRef.current, plansRef.current);
            }

            if (backendProRef.current && !(requirePaid && (refreshedProfile as any).is_pro_trial === true)) {
                return true;
            }
        }

        return false;
    };

    useEffect(() => {
        const backendKnown = hasBackendProInfo(user);
        const backendPro = isBackendPro(user);
        backendProRef.current = backendPro;

        if (customerInfoRef.current) {
            checkSubscriptionStatus(customerInfoRef.current, plansRef.current);
            return;
        }

        if (backendKnown && backendPro) {
            setIsPro(true);
            setSubscriptionStatus((prev) => ({
                isActive: true,
                entitlementId: prev?.entitlementId ?? null,
                productIdentifier: prev?.productIdentifier ?? null,
                planCode: prev?.planCode ?? 'pro',
                billingPeriod: prev?.billingPeriod ?? null,
                expiresAt: prev?.expiresAt ?? null,
                willRenew: prev?.willRenew ?? false,
                store: prev?.store ?? null,
                managementURL: prev?.managementURL ?? null,
            }));
        } else {
            setIsPro(false);
            setSubscriptionStatus((prev) => (prev ? { ...prev, isActive: false } : null));
        }
    }, [user?.id, (user as any)?.is_pro, (user as any)?.plan]);

    useEffect(() => {
        const init = async () => {
            if (isConfigured.current) return;

            try {
                const appUserID = userIdRef.current || undefined;
                if (Platform.OS === 'android') {
                    await Purchases.configure({ apiKey: API_KEYS.google, appUserID });
                } else if (Platform.OS === 'ios') {
                    await Purchases.configure({ apiKey: API_KEYS.apple, appUserID });
                }
                // Configured with the account: it is identified already, and a
                // later sign-out must log it out even if logIn below fails.
                if (appUserID) identifiedRef.current = true;

                Purchases.setLogHandler((level, message) => {
                    if (shouldIgnoreRevenueCatLog(message)) {
                        return;
                    }

                    // Avoid spewing debug logs in release builds even if native defaults change.
                    if (!__DEV__ && level === LOG_LEVEL.DEBUG) {
                        return;
                    }

                    const prefix = `[RevenueCat][${level}]`;
                    if (level === LOG_LEVEL.ERROR) {
                        console.error(prefix, message);
                    } else if (level === LOG_LEVEL.WARN) {
                        console.warn(prefix, message);
                    } else {
                        console.log(prefix, message);
                    }
                });

                if (__DEV__) {
                    await Purchases.setLogLevel(LOG_LEVEL.DEBUG);
                }

                isConfigured.current = true;
                setStoreConfigured(true);

                // A customer lookup failure must not hide the store's purchase options.
                await loadOfferings();

                const customerInfo = await Purchases.getCustomerInfo();
                checkSubscriptionStatus(customerInfo);
            } catch (e) {
                console.error('RevenueCat init error:', e);
            } finally {
                setIsLoading(false);
            }
        };

        initStoreRef.current = init;
        // Not on the launch path: the billing client and the store's requests
        // start once the list is on screen (nothing there needs them).
        return afterFirstScreen(() => { void ensureStore(); }, STORE_SETUP_AFTER_SCREEN_MS);
    }, []);

    // Identify user when they log in or update profile
    useEffect(() => {
        if (!isConfigured.current) return;

        const identifyUser = async () => {
            if (userId) {
                try {
                    const { customerInfo } = await Purchases.logIn(userId);
                    identifiedRef.current = true;
                    checkSubscriptionStatus(customerInfo);

                    if (user?.email) {
                        await Purchases.setEmail(user.email);
                    }
                    if (user?.full_name) {
                        await Purchases.setDisplayName(user.full_name);
                    }
                } catch (e) {
                    console.error('RevenueCat login error:', e);
                }
            } else {
                // User logged out. Configured with no account (anonymous), there
                // is nobody to log out.
                if (!identifiedRef.current) return;
                try {
                    const customerInfo = await Purchases.logOut();
                    checkSubscriptionStatus(customerInfo);
                } catch (e) {
                    console.error('RevenueCat logout error:', e);
                }
            }
        };

        identifyUser();
    }, [storeConfigured, userId, user?.email, user?.full_name]);

    const loadOfferings = async () => {
        try {
            const [offerings, backendPlans] = await Promise.all([
                Purchases.getOfferings(),
                subscriptionApi.getPlans().catch(e => {
                    console.error('Failed to fetch backend plans:', e);
                    return [] as SubscriptionPlan[];
                })
            ]);
            plansRef.current = backendPlans;
            if (customerInfoRef.current) {
                checkSubscriptionStatus(customerInfoRef.current, backendPlans);
            }

            if (offerings.current && offerings.current.availablePackages.length > 0) {
                const merged = offerings.current.availablePackages.map(rcPackage => {
                    // Match by productIdentifier (store ID) or mapped product_id
                    const plan = findPlanByProductId(rcPackage.product.identifier, backendPlans);
                    return {
                        identifier: rcPackage.identifier,
                        product: rcPackage.product,
                        rcPackage,
                        backendPlan: plan
                    };
                });
                setPackages(merged);
            } else {
                setPackages([]);
            }
        } catch (e) {
            console.error('Error loading offerings:', e);
            setPackages([]);
        }
    };

    const reloadOfferings = async () => {
        setIsLoading(true);
        try {
            await ensureStore();
            await loadOfferings();
        } finally {
            setIsLoading(false);
        }
    };

    const purchasePackage = async (pack: MergedPackage) => {
        try {
            if (!isAuthenticated || isGuest || !userId) {
                setError(i18n.t('aux.purchaseProRequired', 'Create an account to purchase Pro.'));
                return false;
            }
            setIsLoading(true);
            await ensureStore();
            const { customerInfo } = await Purchases.purchasePackage(pack.rcPackage);
            const revenueCatStatus = buildSubscriptionStatus(customerInfo, plansRef.current);
            checkSubscriptionStatus(customerInfo);

            const backendConfirmed = await refreshBackendStatusWithRetry(5, 1200, true);
            if (!backendConfirmed) {
                void refreshBackendStatusWithRetry(8, 2000, true);
            }

            const planLabel = revenueCatStatus.billingPeriod === 'yearly'
                ? i18n.t('paywall.planYearlyPro', 'Pro (yearly)')
                : revenueCatStatus.billingPeriod === 'monthly'
                    ? i18n.t('paywall.planMonthlyPro', 'Pro (monthly)')
                    : 'Pro';

            setSuccess({
                title: backendConfirmed
                    ? i18n.t('paywall.purchaseWelcomeTitle', 'Welcome to Pro!')
                    : i18n.t('paywall.purchaseDoneTitle', 'Purchase complete'),
                message: backendConfirmed
                    ? i18n.t('paywall.purchaseActivated', 'Your subscription is active. Your plan: {{plan}}.', { plan: planLabel })
                    : i18n.t('paywall.purchaseSyncing', 'Purchase completed. Your {{plan}} access is being activated on your account now.', { plan: planLabel }),
                iconName: 'workspace-premium',
                iconColor: colors.primary,
            });

            return true;
        } catch (e: any) {
            if (!e.userCancelled) {
                setError(storeErrorText(i18n.t('paywall.purchaseFailed', 'The purchase did not go through. Try again, or check the payment method in your store account.'), e));
            }
            return false;
        } finally {
            setIsLoading(false);
        }
    };

    const isSignedInAccount = isAuthenticated && !isGuest && !!userId;
    const proTrial = getProTrialState(user as any, { signedIn: isSignedInAccount, isPro });

    const startProTrial = async () => {
        if (startingProTrialRef.current) return false;
        if (!isSignedInAccount) {
            setError(i18n.t('paywall.trialSignIn', 'Sign in to try Pro free for {{duration}}.', { duration: i18n.t('paywall.trialDuration', { count: proTrial.days, defaultValue: '{{count}} days' }) }));
            return false;
        }
        startingProTrialRef.current = true;
        setIsStartingProTrial(true);
        try {
            const started = await subscriptionApi.startProTrial();
            await refreshBackendStatusWithRetry(3, 800);
            setSuccess({
                title: i18n.t('paywall.trialStartedTitle', 'Pro is on'),
                message: i18n.t('paywall.trialStartedText', 'Pro is free until {{date}}. Nothing is charged: when it ends, the app goes back to the free plan and your notes stay.', {
                    date: formatAppDate(started.expires_at, i18n.language),
                }),
                iconName: 'workspace-premium',
                iconColor: colors.primary,
            });
            return true;
        } catch (e: any) {
            // 409: already used (e.g. on another phone) or no longer offered; the
            // refreshed profile hides the offer.
            void refreshProfile();
            setError(e?.response?.status === 409
                ? i18n.t('paywall.trialUsed', 'The free Pro trial is no longer available on this account.')
                : i18n.t('paywall.trialFailed', 'Could not start the trial. Check your connection and try again.'));
            return false;
        } finally {
            startingProTrialRef.current = false;
            setIsStartingProTrial(false);
        }
    };

    const restorePurchases = async () => {
        try {
            if (!isAuthenticated || isGuest || !userId) {
                setError(i18n.t('aux.signInRestorePurchases', 'Sign in to restore purchases.'));
                return;
            }
            setIsLoading(true);
            await ensureStore();
            const customerInfo = await Purchases.restorePurchases();
            const revenueCatStatus = buildSubscriptionStatus(customerInfo, plansRef.current);
            checkSubscriptionStatus(customerInfo);

            const backendConfirmed = await refreshBackendStatusWithRetry(5, 1200, true);
            if (!backendConfirmed) {
                void refreshBackendStatusWithRetry(8, 2000, true);
            }
            const hasActiveSubscription = revenueCatStatus.isActive || backendConfirmed;

            setSuccess({
                title: hasActiveSubscription
                    ? i18n.t('paywall.restoredTitle', 'Purchases restored')
                    : i18n.t('paywall.restoreDoneTitle', 'Restore complete'),
                message: hasActiveSubscription
                    ? backendConfirmed
                        ? i18n.t('paywall.restoredActive', 'Your Pro subscription has been restored.')
                        : i18n.t('paywall.restoredSyncing', 'Purchases restored. Your subscription is being activated on your account.')
                    : i18n.t('paywall.restoreNoActive', 'No active subscription was found for this store account.'),
                iconName: hasActiveSubscription ? 'workspace-premium' : 'check-circle-outline',
                iconColor: hasActiveSubscription ? colors.primary : undefined,
            });
        } catch (e: any) {
            setError(storeErrorText(i18n.t('paywall.restoreFailed', 'Could not restore purchases. Check your connection and store account, then try again.'), e));
        } finally {
            setIsLoading(false);
        }
    };

    return (
        <SubscriptionContext.Provider
            value={{
                isPro,
                subscriptionStatus,
                packages,
                purchasePackage,
                restorePurchases,
                reloadOfferings,
                isLoading,
                proTrial,
                startProTrial,
                isStartingProTrial,
            }}
        >
            {children}
            <ErrorModal
                visible={!!error}
                message={error || ''}
                onClose={() => setError(null)}
            />
            <SuccessModal
                visible={!!success}
                title={success?.title}
                message={success?.message || ''}
                iconName={success?.iconName as any}
                iconColor={success?.iconColor}
                onClose={() => setSuccess(null)}
            />
        </SubscriptionContext.Provider>
    );
};

export const useSubscription = () => {
    const context = useContext(SubscriptionContext);
    if (!context) {
        throw new Error('useSubscription must be used within a SubscriptionProvider');
    }
    return context;
};
