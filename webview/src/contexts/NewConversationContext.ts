import { createContext } from 'react';
import { postMessage } from '../vscode';

export type NewConversation = { type: 'newSession' } | { type: 'switchProvider'; providerId: string };
// Every action that opens a new conversation goes through App's handler, which starts a new selection
// before the message leaves, so a reply to work begun for the old one (a parent lookup) is stale at once.
export const NewConversationContext = createContext<(message: NewConversation) => void>(postMessage);
