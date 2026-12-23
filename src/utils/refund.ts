/**
 * How long a refund usually takes to show up for the customer. Saral asks Razorpay for a normal
 * refund, which Razorpay says reaches the original card / UPI / bank in 5–7 working days. Used in
 * every customer-facing "refunded" message so nobody thinks their money is lost.
 */
export const REFUND_ETA = '5–7 working days';

/** Sentence tail for a refund that has been issued, e.g. "… has been refunded <tail>". */
export const REFUND_SHOWS_UP = `to your original payment method. It usually shows in your account within ${REFUND_ETA}, depending on your bank`;

/**
 * Cancelling at least this long before the start time refunds the customer in full, automatically.
 * Any later and the refund isn't automatic: the cancellation becomes a request the business answers.
 * The apps repeat this number in their messages (customer-app/src/utils/refund.ts) — change both.
 */
export const FREE_CANCEL_HOURS = 3;
export const FREE_CANCEL_MS = FREE_CANCEL_HOURS * 60 * 60 * 1000;

/** True while there's still enough time before `startTime` for an automatic full refund. */
export const isFreeCancellation = (startTime: Date, now = Date.now()): boolean =>
  startTime.getTime() - now >= FREE_CANCEL_MS;
