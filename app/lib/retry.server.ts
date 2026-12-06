// A write that must not be lost to one failed round trip: tried twice, then logged and answered false.

import { logEvent } from "@dustinedwards/site-runtime/log";

/** Runs `write` (which must be safe to repeat), once more if it throws. True when it went through; false, logged under `event`, when it did not. */
export async function retryOnce(
  event: string,
  fields: Record<string, unknown>,
  write: () => Promise<void>,
): Promise<boolean> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await write();
      return true;
    } catch (error) {
      logEvent(event, { ...fields, attempt, error: String(error) }, { level: "error" });
    }
  }
  return false;
}
