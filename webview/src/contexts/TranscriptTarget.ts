import { createContext } from 'react';

export const TranscriptTarget = createContext<{ sessionId: string | null; workspace: string } | null>(null);
