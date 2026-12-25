/**
 * Message persistor: hooks into message_end to store every message in SQLite.
 */

import type { LcmStore } from "./db/store.js";

export interface PersistorState {
  store: LcmStore | null;
  conversationId: string | null;
}

/**
 * Persist a finalized message to the store.
 * Returns true if newly inserted, false if skipped (duplicate or uninitialized).
 */
export function persistMessage(
  state: PersistorState,
  message: any,
  entryId: string | null,
): boolean {
  if (!state.store || !state.conversationId) return false;
  if (!message || !message.role) return false;

  const stored = state.store.appendMessage(state.conversationId, entryId, message);
  return stored !== null;
}
