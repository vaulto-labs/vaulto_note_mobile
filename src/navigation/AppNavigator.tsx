import React, { useEffect } from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { NotesListScreen } from '../screens/NotesListScreen';
import { NoteEditScreen } from '../screens/NoteEditScreen';
import { SettingsScreen } from '../screens/SettingsScreen';
import { AskNotesScreen } from '../screens/AskNotesScreen';
import { PaywallScreen } from '../screens/PaywallScreen';
import { colors } from '../theme/colors';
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
 * Screens other than the list load when first opened (getComponent: with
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
                getComponent={() => SignInScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="SignUp"
                getComponent={() => SignUpScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="EmailVerification"
                getComponent={() => EmailVerificationScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="ForgotPassword"
                getComponent={() => ForgotPasswordScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="ResetPassword"
                getComponent={() => ResetPasswordScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="LegalAcceptance"
                getComponent={() => LegalAcceptanceScreen}
                options={{ headerShown: false }}
            />

            <Stack.Screen
                name="NotesList"
                component={NotesListScreen}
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
                getComponent={() => SettingsScreen}
                options={{
                    headerShown: false,
                }}
            />
            <Stack.Screen
                name="Trash"
                getComponent={() => TrashScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="Widgets"
                getComponent={() => WidgetBuilderScreen}
                options={{ headerShown: false }}
            />
            <Stack.Screen
                name="AskNotes"
                getComponent={() => AskNotesScreen}
                options={{
                    headerShown: false,
                }}
            />
            <Stack.Screen
                name="Paywall"
                getComponent={() => PaywallScreen}
                options={{
                    headerShown: false,
                    presentation: 'modal',
                }}
            />
        </Stack.Navigator>
    );
};
