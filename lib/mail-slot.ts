/** 6:00 IST is 00:30 UTC. India does not observe daylight saving. */
export const MAIL_SLOT_UTC_HOUR = 0;
export const MAIL_SLOT_UTC_MINUTE = 30;

/** The latest 00:30 UTC instant that is not in the future. */
export function scheduledSlot(now: Date): Date {
  const slot = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), MAIL_SLOT_UTC_HOUR, MAIL_SLOT_UTC_MINUTE, 0, 0));
  if (now.getTime() < slot.getTime()) slot.setUTCDate(slot.getUTCDate() - 1);
  return slot;
}

export function isMondaySlot(slot: Date): boolean {
  return slot.getUTCDay() === 1;
}
