import React, { createContext, useContext, ReactNode } from 'react';
import { Note, NoteImprovement, NotePrivacy, StorageScope } from '../api/notes';
import { useNotes, NoteAudio, type NoteUpdateBuilder } from '../hooks/useNotes';
import type { TrashEntry } from '../services/DatabaseService';
import type { OpenText } from '../utils/openNoteText';

interface NotesContextType {
    notes: Note[];
    loading: boolean;
    error: string | null;
    isHydrated: boolean;
    isInitialSyncComplete: boolean;
    fetchNotes: () => Promise<void>;
    syncNotes: () => Promise<void>;
    createNote: (data: {
        id?: string;
        title?: string;
        content: string;
        audio?: NoteAudio;
        storage_scope?: StorageScope;
        privacy?: NotePrivacy;
        is_protected?: boolean;
    }) => Promise<Note>;
    /** `open`: from an editor, what its text comes from; a stored text it has not seen is kept (utils/openNoteText). */
    updateNote: (id: string, updates: Partial<Note> & { audio?: NoteAudio | null }, open?: OpenText) => Promise<Note>;
    /** An update built from the note's latest saved copy, in its write queue (hooks/useNotes). */
    updateNoteWith: (id: string, build: NoteUpdateBuilder, open?: OpenText) => Promise<Note | null>;
    /** Reads the stored note after the writes before it, inside its write queue. */
    withStoredNote: (id: string, use: (stored: Note | null) => void) => Promise<void>;
    /** `onlyIf` is asked about the note as stored; resolves to whether it is deleted. */
    deleteNote: (id: string, onlyIf?: (stored: Note) => boolean) => Promise<boolean>;
    /** Deleted notes kept for 30 days, newest first. */
    listTrash: () => Promise<TrashEntry[]>;
    /** Recreates a trashed note; returns its new id. */
    restoreFromTrash: (id: string) => Promise<string | null>;
    /** Deletes trashed notes for good (all when no ids are given). */
    deleteFromTrash: (ids?: string[]) => Promise<number>;
    searchNotes: (query: string) => Promise<void>;
    getAllNotes: () => Note[];
    lockedCount: number;
    attachAudioToNote: (id: string, audio: NoteAudio) => Promise<Note>;
    removeAudioFromNote: (id: string) => Promise<Note>;
    createImprovement: (noteId: string, params: { content: string; title?: string; label?: string; optionId?: string }) => Promise<NoteImprovement>;
    updateImprovement: (
        noteId: string,
        improvementId: string,
        updates: { content?: string; title?: string; label?: string; optionId?: string; deleted?: boolean },
        open?: OpenText,
    ) => Promise<NoteImprovement>;
    deleteImprovement: (noteId: string, improvementId: string) => Promise<void>;
    setActiveVariant: (noteId: string, variantId: string | null) => Promise<void>;
    pinNote: (id: string) => Promise<void>;
    unpinNote: (id: string) => Promise<void>;
    batchPinNotes: (ids: string[]) => Promise<void>;
    batchUnpinNotes: (ids: string[]) => Promise<void>;
    batchDeleteNotes: (ids: string[]) => Promise<void>;
    updateNoteStorageScope: (id: string, storageScope: StorageScope) => Promise<void>;
    updateNoteProtection: (id: string, next: { isProtected: boolean; sync: boolean }) => Promise<void>;
    updateNotePrivacy: (id: string, privacy: NotePrivacy) => Promise<void>;
    // decrypt removed – decryption is handled inside useNotes hook
}

const NotesContext = createContext<NotesContextType | undefined>(undefined);

export const NotesProvider = ({ children }: { children: ReactNode }) => {
    const notesData = useNotes();
    return (
        <NotesContext.Provider value={notesData}>
            {children}
        </NotesContext.Provider>
    );
};

export const useNotesContext = () => {
    const context = useContext(NotesContext);
    if (!context) {
        throw new Error('useNotesContext must be used within NotesProvider');
    }
    return context;
};
