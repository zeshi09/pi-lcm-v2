/**
 * Footer status widget showing concise LCM stats.
 * Keep under 20 chars for narrow terminals.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LcmStore } from "./db/store.js";

export function updateStatus(
  store: LcmStore | null,
  conversationId: string | null,
  ctx: ExtensionContext,
): void {
  if (!store || !conversationId) {
    ctx.ui.setStatus("lcm", "");
    return;
  }

  try {
    const stats = store.getStats(conversationId);
    ctx.ui.setStatus("lcm", `LCM: ${stats.messages}msg/${stats.summaries}sum`);
  } catch {
    ctx.ui.setStatus("lcm", "");
  }
}
