import { useTranslation } from 'react-i18next';
import React, { useEffect, useRef, useState } from 'react';
import {
    Text,
    TextInput,
    TouchableOpacity,
    View,
    KeyboardAvoidingView,
    ScrollView,
    StyleSheet,
} from 'react-native';
import { isOnDeviceAIOnly, useOnDeviceAIOnly } from '../utils/onDeviceOnly';

import { useNavigation, useRoute } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { SocialSignInButtons } from '../components/SocialSignInButtons';
import { ScreenContainer } from '../components/ScreenContainer';

import { colors } from '../theme/colors';
import { spacing } from '../theme/spacing';

import { getErrorMessage } from '../utils/errorMessage';
import { authApi } from '../api/auth';
import { MaterialIcons } from '@expo/vector-icons';
import { createStyles } from '../theme/createStyles';
import { rtlFlip } from '../i18n/direction';
import { appAlert } from '../components/AppAlert';
import { storage } from '../utils/storage';
import { useCompleteSignIn } from '../navigation/useCompleteSignIn';
import { useFormKeyboard } from '../hooks/useFormKeyboard';

// Trial minutes a new account gets: the registration plan on the gateway
// (subscription_plans.apply_on_registration, 30 on prod; see also auth.signUpPerk).
const NEW_ACCOUNT_MINUTES = 30;

export const SignInScreen = () => {
    useOnDeviceAIOnly(); // drawn again when the server's own models appear
    const { t } = useTranslation();
    const navigation = useNavigation<NativeStackNavigationProp<any>>();
    const route = useRoute<any>();

    // Coming from email verification, or signed out with notes kept on the device:
    // that person has an account, so "welcome back" fits. Everyone else is most
    // likely a guest deciding whether an account is worth it.
    const verifiedEmail: string | undefined = route.params?.email;
    const [keptAfterSignOut, setKeptAfterSignOut] = useState(false);
    useEffect(() => {
        void storage.getKeepLocalNotes().then(setKeptAfterSignOut).catch(() => setKeptAfterSignOut(false));
    }, []);
    const returning = !!verifiedEmail || keptAfterSignOut;

    const [email, setEmail] = useState(verifiedEmail ?? '');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [loading, setLoading] = useState(false);
    const [socialBusy, setSocialBusy] = useState(false);
    const form = useFormKeyboard();
    const emailRef = useRef<TextInput>(null);
    const passwordRef = useRef<TextInput>(null);

    const completeSignIn = useCompleteSignIn();

    const handleEmailSignIn = async () => {
        if (loading || socialBusy) return;
        if (!email || !password) {
            appAlert(t("common.errorTitle"), t("common.fillFields"));
            return;
        }

        setLoading(true);
        try {
            const result = await authApi.login(email, password);
            await completeSignIn(result, 'email');
        } catch (err) {
            const message = getErrorMessage(err, t("auth.signInFailed"));
            appAlert(t("auth.signInFailed"), message);
        } finally {
            setLoading(false);
        }
    };

    return (
        <ScreenContainer>
            <KeyboardAvoidingView
                behavior={form.keyboardBehavior}
                style={styles.container}
            >
                <ScrollView
                    ref={form.scrollRef}
                    contentContainerStyle={[styles.scrollContent, { paddingBottom: form.bottomInset + spacing.m }]}
                    keyboardShouldPersistTaps="handled"
                >
                    <View ref={form.contentRef} collapsable={false} style={styles.formContent}>
                    <TouchableOpacity
                        style={styles.backButton}
                        onPress={() => navigation.goBack()}
                        activeOpacity={0.8}
                        accessibilityRole="button"
                        accessibilityLabel={t('a11y.back', 'Back')}
                    >
                        <MaterialIcons name="arrow-back" size={24} color={colors.text} style={rtlFlip} />
                    </TouchableOpacity>

                    <View style={styles.content}>
                        {returning ? (
                            <>
                                <Text style={styles.title}>{t("auth.welcomeBack", "Welcome Back")}</Text>
                                <Text style={styles.subtitle}>{t("auth.signInToContinue", "Sign in to continue")}</Text>
                            </>
                        ) : (
                            <>
                                <Text style={styles.title}>
                                    {isOnDeviceAIOnly()
                                        ? t("auth.createAccount", "Create Account")
                                        : t("auth.newUserTitle", "Keep your notes and get {{minutes}} free minutes", { minutes: NEW_ACCOUNT_MINUTES })}
                                </Text>
                                {!isOnDeviceAIOnly() && <Text style={styles.subtitleTight}>
                                    {t("auth.newUserSubtitle", "A free account. The minutes come with a new one.")}
                                </Text>}
                                <View style={styles.benefits}>
                                    {!isOnDeviceAIOnly() && <Benefit icon="auto-awesome" text={t("auth.benefitAI", "AI tidies up text, finds tasks and answers questions about your notes")} />}
                                    <Benefit icon="lock-outline" text={t("auth.benefitSync", "Sync across your devices with end-to-end encryption")} />
                                    <Benefit icon="move-to-inbox" text={t("auth.benefitKeepNotes", "Notes you made without an account come with you")} />
                                </View>
                            </>
                        )}

                        <View style={styles.buttonContainer}>
                            <SocialSignInButtons disabled={loading} onBusyChange={setSocialBusy} />

                            <View style={styles.separator}>
                                <View style={styles.separatorLine} />
                                <Text style={styles.separatorText}>{t("auth.orWithEmail", "or with email")}</Text>
                                <View style={styles.separatorLine} />
                            </View>

                            <View style={styles.inputGroup}>
                                <Text style={styles.label}>{t("auth.email")}</Text>
                                <TextInput
                                    ref={emailRef}
                                    style={styles.input}
                                    placeholder={t("auth.emailPlaceholder", "name@example.com")}
                                    placeholderTextColor={colors.textSecondary}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    keyboardType="email-address"
                                    autoComplete="email"
                                    textContentType="emailAddress"
                                    returnKeyType="next"
                                    submitBehavior="submit"
                                    onSubmitEditing={() => passwordRef.current?.focus()}
                                    onFocus={() => form.onFieldFocus(emailRef)}
                                    accessibilityLabel={t("auth.email")}
                                    value={email}
                                    onChangeText={setEmail}
                                />
                            </View>

                            <View style={styles.inputGroup}>
                                <Text style={styles.label}>{t("auth.password")}</Text>
                                <View style={styles.passwordInputWrapper}>
                                    <TextInput
                                        ref={passwordRef}
                                        style={[styles.input, styles.passwordInput]}
                                        placeholder={t("auth.passwordPlaceholder", "Enter your password")}
                                        placeholderTextColor={colors.textSecondary}
                                        secureTextEntry={!showPassword}
                                        autoComplete="current-password"
                                        textContentType="password"
                                        returnKeyType="go"
                                        onSubmitEditing={() => { void handleEmailSignIn(); }}
                                        onFocus={() => form.onFieldFocus(passwordRef)}
                                        accessibilityLabel={t("auth.password")}
                                        value={password}
                                        onChangeText={setPassword}
                                    />
                                    <TouchableOpacity
                                        style={styles.eyeButton}
                                        onPress={() => setShowPassword(prev => !prev)}
                                        activeOpacity={0.8}
                                        accessibilityRole="button"
                                        accessibilityLabel={showPassword
                                            ? t("auth.hidePassword", "Hide password")
                                            : t("auth.showPassword", "Show password")}
                                    >
                                        <MaterialIcons
                                            name={showPassword ? 'visibility-off' : 'visibility'}
                                            size={20}
                                            color={colors.textSecondary}
                                        />
                                    </TouchableOpacity>
                                </View>
                            </View>

                            <TouchableOpacity
                                onPress={() => navigation.navigate('ForgotPassword')}
                                style={styles.forgotPasswordButton}
                            >
                                <Text style={styles.forgotPasswordText}>{t("auth.forgotPassword", "Forgot Password?")}</Text>
                            </TouchableOpacity>

                            <TouchableOpacity
                                style={[styles.button, loading && styles.buttonDisabled]}
                                onPress={handleEmailSignIn}
                                disabled={loading || socialBusy}
                            >
                                <Text style={styles.buttonText}>
                                    {loading ? t("auth.signingIn", "Signing in...") : t("auth.signIn", "Sign In")}
                                </Text>
                            </TouchableOpacity>

                            <TouchableOpacity
                                style={styles.signUpButton}
                                onPress={() => navigation.navigate('SignUp')}
                            >
                                <Text style={styles.signUpText}>
                                    {t("auth.dontHaveAccount", "Don't have an account?")} <Text style={styles.signUpLink}>{t("auth.signUp", "Sign Up")}</Text>
                                </Text>
                            </TouchableOpacity>

                            {/* Without an account the app keeps working: say so plainly. */}
                            <TouchableOpacity
                                style={styles.notNowButton}
                                onPress={() => navigation.goBack()}
                                accessibilityRole="button"
                            >
                                <Text style={styles.notNowText}>{t("common.notNow", "Not now")}</Text>
                            </TouchableOpacity>
                        </View>
                    </View>
                    </View>
                </ScrollView>
            </KeyboardAvoidingView>
        </ScreenContainer>
    );
};

const Benefit = ({ icon, text }: { icon: keyof typeof MaterialIcons.glyphMap; text: string }) => (
    <View style={styles.benefitRow}>
        <View style={styles.benefitIcon}>
            <MaterialIcons name={icon} size={18} color={colors.primary} />
        </View>
        <Text style={styles.benefitText}>{text}</Text>
    </View>
);

const styles = createStyles(() => ({
    container: {
        flex: 1,
    },
    backButton: {
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: spacing.s,
        marginStart: spacing.s,
        alignSelf: 'flex-start',
    },
    content: {
        flex: 1,
        paddingHorizontal: spacing.m,
        paddingTop: spacing.l,
        paddingBottom: spacing.xxl,
    },
    formContent: {
        flexGrow: 1,
    },
    scrollContent: {
        width: '100%',
        maxWidth: 520,
        alignSelf: 'center',
        flexGrow: 1,
    },
    title: {
        fontSize: 30,
        lineHeight: 36,
        fontWeight: '700',
        letterSpacing: -0.7,
        color: colors.text,
        marginBottom: 6,
    },
    subtitle: {
        fontSize: 16,
        lineHeight: 22,
        color: colors.textSecondary,
        marginBottom: spacing.xl,
    },
    subtitleTight: {
        fontSize: 15,
        lineHeight: 21,
        color: colors.textSecondary,
        marginBottom: spacing.l,
    },
    benefits: {
        gap: spacing.s,
        marginBottom: spacing.xl,
    },
    benefitRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.s,
    },
    benefitIcon: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.primaryLight,
    },
    benefitText: {
        flex: 1,
        fontSize: 15,
        lineHeight: 21,
        color: colors.text,
    },
    buttonContainer: {
        gap: spacing.s,
    },
    inputGroup: {
        marginBottom: spacing.xs,
    },
    label: {
        fontSize: 13,
        lineHeight: 18,
        fontWeight: '500',
        color: colors.textSecondary,
        marginBottom: 6,
    },
    input: {
        backgroundColor: colors.surface,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 14,
        minHeight: 52,
        paddingHorizontal: spacing.m,
        paddingVertical: spacing.s,
        color: colors.text,
        fontSize: 16,
    },
    passwordInputWrapper: {
        position: 'relative',
    },
    passwordInput: {
        paddingRight: spacing.xxl + spacing.s,
    },
    eyeButton: {
        position: 'absolute',
        right: 0,
        top: '50%',
        marginTop: -24,
        width: 48,
        height: 48,
        alignItems: 'center',
        justifyContent: 'center',
    },
    forgotPasswordButton: {
        alignSelf: 'flex-end',
        minHeight: 44,
        justifyContent: 'center',
        paddingHorizontal: spacing.xs,
        marginBottom: spacing.xs,
    },
    forgotPasswordText: {
        fontSize: 14,
        fontWeight: '500',
        color: colors.primary,
    },
    button: {
        backgroundColor: colors.primary,
        borderRadius: 26,
        minHeight: 52,
        paddingHorizontal: spacing.l,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 0,
    },
    buttonDisabled: {
        opacity: 0.7,
    },
    buttonText: {
        fontSize: 16,
        fontWeight: '600',
        color: colors.onPrimary,
    },
    separator: {
        flexDirection: 'row',
        alignItems: 'center',
        marginVertical: spacing.m,
    },
    separatorLine: {
        flex: 1,
        height: StyleSheet.hairlineWidth,
        backgroundColor: colors.border,
    },
    separatorText: {
        fontSize: 13,
        color: colors.textTertiary,
        paddingHorizontal: spacing.m,
    },
    signUpButton: {
        marginTop: spacing.xs,
        minHeight: 48,
        justifyContent: 'center',
        alignItems: 'center',
    },
    signUpText: {
        fontSize: 15,
        color: colors.textSecondary,
    },
    signUpLink: {
        color: colors.primary,
        fontWeight: '600',
    },
    notNowButton: {
        minHeight: 48,
        justifyContent: 'center',
        alignItems: 'center',
    },
    notNowText: {
        fontSize: 15,
        fontWeight: '500',
        color: colors.textSecondary,
    },
}));
