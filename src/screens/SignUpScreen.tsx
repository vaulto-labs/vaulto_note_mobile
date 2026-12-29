import { useTranslation } from 'react-i18next';
import React, { useRef, useState } from 'react';
import {
    Text,
    TextInput,
    TouchableOpacity,
    View,
    KeyboardAvoidingView,
    ScrollView,
    Linking,
    StyleSheet,
} from 'react-native';
import { isOnDeviceAIOnly, useOnDeviceAIOnly } from '../utils/onDeviceOnly';
import { useNavigation } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { SocialSignInButtons } from '../components/SocialSignInButtons';
import { ScreenContainer } from '../components/ScreenContainer';
import { colors } from '../theme/colors';
import { typography } from '../theme/typography';
import { spacing } from '../theme/spacing';
import { MaterialIcons } from '@expo/vector-icons';
import { authApi } from '../api/auth';
import { getErrorMessage } from '../utils/errorMessage';
import { createStyles } from '../theme/createStyles';
import { rtlFlip } from '../i18n/direction';
import { appAlert } from '../components/AppAlert';
import { useFormKeyboard } from '../hooks/useFormKeyboard';

export const SignUpScreen = () => {
    useOnDeviceAIOnly(); // drawn again when the server's own models appear
    const { t } = useTranslation();
    const navigation = useNavigation<NativeStackNavigationProp<any>>();
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [showConfirmPassword, setShowConfirmPassword] = useState(false);
    const [loading, setLoading] = useState(false);
    const [socialBusy, setSocialBusy] = useState(false);
    const [termsAccepted, setTermsAccepted] = useState(false);
    const form = useFormKeyboard();
    const emailRef = useRef<TextInput>(null);
    const passwordRef = useRef<TextInput>(null);
    const confirmRef = useRef<TextInput>(null);

    const handleSignUp = async () => {
        if (loading || socialBusy) return;
        if (!email || !password || !confirmPassword) {
            appAlert(t("common.errorTitle"), t("common.fillFields"));
            return;
        }

        if (password !== confirmPassword) {
            appAlert(t("common.errorTitle"), t("common.passwordsMatchError"));
            return;
        }

        if (!termsAccepted) {
            appAlert(t("common.errorTitle"), t("common.agreeToTerms"));
            return;
        }

        setLoading(true);
        try {
            await authApi.register({ email, password, termsAccepted: true });
            navigation.navigate('EmailVerification', { email, password });
        } catch (err: any) {
            const message = getErrorMessage(err, 'Registration failed');
            appAlert(t("auth.registrationFailed", "Registration Failed"), message);
        } finally {
            setLoading(false);
        }
    };

    const openLink = async (url: string) => {
        try {
            const supported = await Linking.canOpenURL(url);
            if (supported) {
                await Linking.openURL(url);
            } else {
                appAlert(t("common.errorTitle"), `Don't know how to open this URL: ${url}`);
            }
        } catch (error) {
            appAlert(t("common.errorTitle"), t("common.failedOpenLink", "An error occurred while trying to open the link."));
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
                    <View ref={form.contentRef} collapsable={false}>
                    <TouchableOpacity
                        style={styles.backButton}
                        onPress={() => navigation.goBack()}
                        activeOpacity={0.8}
                        accessibilityRole="button"
                        accessibilityLabel={t('a11y.back', 'Back')}
                    >
                        <MaterialIcons name="arrow-back" size={24} color={colors.text} style={rtlFlip} />
                    </TouchableOpacity>

                    <View style={styles.header}>
                        <Text style={styles.title}>{t("auth.createAccount", "Create Account")}</Text>
                        <Text style={styles.subtitle}>{isOnDeviceAIOnly()
                            ? t("auth.benefitSync", "Sync across your devices with end-to-end encryption")
                            : t("auth.signUpPerk", "30 minutes of transcription free")}</Text>
                    </View>

                    <View style={styles.form}>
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
                                    placeholder={t("auth.createPasswordPlaceholder", "Create a password")}
                                    placeholderTextColor={colors.textSecondary}
                                    secureTextEntry={!showPassword}
                                    autoComplete="new-password"
                                    textContentType="newPassword"
                                    returnKeyType="next"
                                    submitBehavior="submit"
                                    onSubmitEditing={() => confirmRef.current?.focus()}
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

                        <View style={styles.inputGroup}>
                            <Text style={styles.label}>{t("auth.confirmPassword", "Confirm Password")}</Text>
                            <View style={styles.passwordInputWrapper}>
                                <TextInput
                                    ref={confirmRef}
                                    style={[styles.input, styles.passwordInput]}
                                    placeholder={t("auth.repeatPasswordPlaceholder", "Repeat your password")}
                                    placeholderTextColor={colors.textSecondary}
                                    secureTextEntry={!showConfirmPassword}
                                    autoComplete="new-password"
                                    textContentType="newPassword"
                                    returnKeyType="done"
                                    onFocus={() => form.onFieldFocus(confirmRef)}
                                    accessibilityLabel={t("auth.confirmPassword", "Confirm Password")}
                                    value={confirmPassword}
                                    onChangeText={setConfirmPassword}
                                />
                                <TouchableOpacity
                                    style={styles.eyeButton}
                                    onPress={() => setShowConfirmPassword(prev => !prev)}
                                    activeOpacity={0.8}
                                    accessibilityRole="button"
                                    accessibilityLabel={showConfirmPassword
                                        ? t("auth.hidePassword", "Hide password")
                                        : t("auth.showPassword", "Show password")}
                                >
                                    <MaterialIcons
                                        name={showConfirmPassword ? 'visibility-off' : 'visibility'}
                                        size={20}
                                        color={colors.textSecondary}
                                    />
                                </TouchableOpacity>
                            </View>
                        </View>

                        <View style={styles.termsContainer}>
                            <TouchableOpacity
                                style={styles.checkbox}
                                onPress={() => setTermsAccepted(!termsAccepted)}
                                activeOpacity={0.8}
                            >
                                <MaterialIcons
                                    name={termsAccepted ? 'check-box' : 'check-box-outline-blank'}
                                    size={24}
                                    color={termsAccepted ? colors.primary : colors.textSecondary}
                                />
                            </TouchableOpacity>
                            <View style={styles.termsTextContainer}>
                                <Text style={styles.termsText}>
                                    {t("auth.iAgreeToThe", "I agree to the")}{' '}
                                    <Text
                                        style={styles.linkText}
                                        onPress={() => openLink('https://vaultonote.com/terms')}
                                    >
                                        {t("auth.termsOfService", "Terms of Service")}
                                    </Text>
                                    {' '}{t("auth.and", "and")}{' '}
                                    <Text
                                        style={styles.linkText}
                                        onPress={() => openLink('https://vaultonote.com/privacy')}
                                    >
                                        {t("auth.privacyPolicy", "Privacy Policy")}
                                    </Text>
                                </Text>
                            </View>
                        </View>

                        <TouchableOpacity
                            style={[styles.button, loading && styles.buttonDisabled]}
                            onPress={handleSignUp}
                            disabled={loading || socialBusy}
                        >
                            <Text style={styles.buttonText}>
                                {loading ? t("auth.creatingAccount", "Creating account...") : t("auth.signUp", "Sign Up")}
                            </Text>
                        </TouchableOpacity>
                    </View>

                    <View style={styles.footer}>
                        <Text style={styles.footerText}>{t("auth.alreadyHaveAccount", "Already have an account?")} </Text>
                        <TouchableOpacity onPress={() => navigation.navigate('SignIn')}>
                            <Text style={styles.footerLink}>{t("auth.signIn", "Sign In")}</Text>
                        </TouchableOpacity>
                    </View>
                    </View>
                </ScrollView>
            </KeyboardAvoidingView>
        </ScreenContainer>
    );
};

const styles = createStyles(() => ({
    container: {
        flex: 1,
    },
    scrollContent: {
        width: '100%',
        maxWidth: 520,
        alignSelf: 'center',
        flexGrow: 1,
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
    header: {
        marginTop: spacing.xl,
        paddingHorizontal: spacing.m,
        marginBottom: spacing.xl,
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
    },
    form: {
        paddingHorizontal: spacing.m,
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
    inputGroup: {
        marginBottom: spacing.l,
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
        right: spacing.s,
        top: '50%',
        marginTop: -12,
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
    },
    termsContainer: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        marginBottom: spacing.l,
    },
    checkbox: {
        marginRight: spacing.s,
        marginTop: 0,
    },
    termsTextContainer: {
        flex: 1,
        justifyContent: 'center',
    },
    termsText: {
        ...typography.caption,
        color: colors.textSecondary,
        lineHeight: 20,
    },
    linkText: {
        color: colors.primary,
        fontWeight: '600',
    },
    button: {
        backgroundColor: colors.primary,
        borderRadius: 26,
        minHeight: 52,
        paddingHorizontal: spacing.l,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: spacing.s,
    },
    buttonDisabled: {
        opacity: 0.7,
    },
    buttonText: {
        fontSize: 16,
        fontWeight: '600',
        color: colors.onPrimary,
    },
    footer: {
        flexDirection: 'row',
        justifyContent: 'center',
        padding: spacing.xl,
        marginTop: 'auto',
    },
    footerText: {
        ...typography.body,
        color: colors.textSecondary,
    },
    footerLink: {
        ...typography.body,
        color: colors.primary,
        fontWeight: '600',
    },
}));
