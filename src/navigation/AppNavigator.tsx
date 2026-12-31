import React, { useEffect } from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { NotesListScreen } from '../screens/NotesListScreen';
import { NoteEditScreen } from '../screens/NoteEditScreen';
import { SettingsScreen } from '../screens/SettingsScreen';
import { AskNotesScreen } from '../screens/AskNotesScreen';
import { PaywallScreen } from '../screens/PaywallScreen';
import { colors } from '../theme/colors';
import { ThemeRemount } from '../theme/ThemeContext';
import { afterFirstScreen } from '../utils/firstScreen';

import { SignInScreen } from '../screens/SignInScreen';
import { SignUpScreen } from '../screens/SignUpScreen';
import { EmailVerificationScreen } from '../screens/EmailVerificationScreen';
import { ForgotPasswordScreen } from '../screens/ForgotPasswordScreen';
import { ResetPasswordScreen } from '../screens/ResetPasswordScreen';
import { LegalAcceptanceScreen } from '../screens/LegalAcceptanceScreen';
import { TrashScreen } from '../screens/TrashScreen';
import { WidgetBuilderScreen } from '../screens/WidgetBuilderScreen';


const Stack = createNativeStackNavigator();

/**
 * A screen mounted anew when the theme changes, for its cached styles; the
 * stack and the note being written stay (NoteEdit follows the theme itself).
 * `load` runs at the first render: the screen's module loads when it is opened.
 */
const themed = (load: () => React.ComponentType<any>) => (props: object) => {
    const Screen = load();
    return <ThemeRemount><Screen {...props} /></ThemeRemount>;
};
const ThemedSignInScreen = themed(() => SignInScreen);
const ThemedSignUpScreen = themed(() => SignUpScreen);
const ThemedEmailVerificationScreen = themed(() => EmailVerificationScreen);
const ThemedForgotPasswordScreen = themed(() => ForgotPasswordScreen);
const ThemedResetPasswordScreen = themed(() => ResetPasswordScreen);
const ThemedLegalAcceptanceScreen = themed(() => LegalAcceptanceScreen);
const ThemedSettingsScreen = themed(() => SettingsScreen);
const ThemedTrashScreen = themed(() => TrashScreen);
const ThemedWidgetBuilderScreen = themed(() => WidgetBuilderScreen);
const ThemedAskNotesScreen = themed(() => AskNotesScreen);
const ThemedPaywallScreen = themed(() => PaywallScreen);
const ThemedNotesListScreen = themed(() => NotesListScreen);

/**
 * Screens other than the list load when first opened (`themed`, getComponent: with
 * inline requires, see metro.config.js, a module loads where it is first
 * used), so a cold start does not run their code before the notes appear.
 * The note screen, opened most, is loaded this long after the list is on
 * screen, so the first tap on a note does not wait for it.
 */
const NOTE_SCREEN_PRELOAD_MS = 1500;

export const AppNavigator = ({ initialRouteName }: { initialRouteName?: string }) => {
    const resolvedInitialRoute = initialRouteName ?? 'NotesList';
    useEffect(() => afterFirstScreen(() => {
        // Referencing the screen is what loads its module (inline requires).
        void NoteEditScreen;
    }, NOTE_SCREEN_PRELOAD_MS), []);
    return (
        <Stack.Navigator
            initialRouteName={resolvedInitialRoute}
            screenOptions={{
                headerShown: true,
                headerStyle: {
                    backgroundColor: colors.background,
                },
                headerTintColor: colors.text,
                headerShadowVisible: false,
                // Keeps transitions from flashing white in the dark theme.
                contentStyle: { backgroundColor: colors.background },
            }}
        >
            <Stack.Screen
                name="SignIn"
                component={ThemedSignInScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="SignUp"
                component={ThemedSignUpScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="EmailVerification"
                component={ThemedEmailVerificationScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="ForgotPassword"
                component={ThemedForgotPasswordScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="ResetPassword"
                component={ThemedResetPasswordScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="LegalAcceptance"
                component={ThemedLegalAcceptanceScreen}
                options={{ headerShown: false }}
            />

            <Stack.Screen
                name="NotesList"
                component={ThemedNotesListScreen}
                options={{
                    headerShown: false,
                    animation: 'none', // Disable animation for the initial screen
                }}
            />
            <Stack.Screen
                name="NoteEdit"
                getComponent={() => NoteEditScreen}
                options={{
                    headerShown: false,
                }}
            />
            <Stack.Screen
                name="Settings"
                component={ThemedSettingsScreen}
                options={{
                    headerShown: false,
                }}
            />
            <Stack.Screen
                name="Trash"
                component={ThemedTrashScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="Widgets"
                component={ThemedWidgetBuilderScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="AskNotes"
                component={ThemedAskNotesScreen}
                options={{
                    headerShown: false,
                }}
            />
            <Stack.Screen
                name="Paywall"
                component={ThemedPaywallScreen}
                options={{
                    headerShown: false,
                    presentation: 'modal',
                }}
            />
        </Stack.Navigator>
    );
};
