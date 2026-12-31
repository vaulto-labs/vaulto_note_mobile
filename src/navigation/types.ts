export type RootStackParamList = {
    SignIn: undefined;
    SignUp: undefined;
    LegalAcceptance: { legalToken: string; provider?: 'google' | 'email' | string };
    NotesList: {
        startRecordingAt?: number;
        shortcutNoteId?: string;
        /** Widget "record into #tag": the recording becomes a note with this tag. */
        recordTag?: string;
        recordTitle?: string;
        /** Widget "open #tag": the list filtered by it (stamped, so the same tag again re-applies). */
        filterTag?: string;
        filterTagAt?: number;
    } | undefined;
    NoteEdit: {
        noteId?: string;
        initialRecording?: any;
        initialTranscribe?: boolean;
        /** Shared audio is someone else's speech: always plain text, never a command. */
        initialDictateOnly?: boolean;
        initialStorageScope?: 'sync' | 'local_only';
        initialPrivacy?: 'normal' | 'hidden';
        /** Text shared from another app ("Share -> Vaulto"). */
        sharedText?: string;
        /** Created from the list filtered by this tag: the note gets it when the user leaves it. */
        initialTag?: string;
        /** A new note's title (a widget's "record the meeting" gives the event's name). */
        initialTitle?: string;
        /** "Handwritten note": a new note that opens straight on a blank drawing. */
        initialDrawing?: boolean;
    };
    /** page: one group of settings (none: the list of them); section 'voice': set up AI on this device. */
    Settings: {
        section?: 'voice';
        page?: 'main' | 'account' | 'voice' | 'ai' | 'sync' | 'reminders' | 'transfer' | 'advanced';
    } | undefined;
    Trash: undefined;
    AskNotes: { question?: string; recentDays?: number } | undefined;
    /** The widget builder; bindAppWidgetId: a widget placed from the launcher list waits for its choice. */
    /** create: "new widget" opened at this time (vaultonote://widgets/new); editId: the widget being edited (kept across a recreated activity). */
    Widgets: { bindAppWidgetId?: number; create?: number; editId?: string } | undefined;
};
