import Razorpay from 'razorpay';
import { env } from '@/config';
import { logger } from '@/utils/logger';
import { ApiError } from '@/utils/ApiError';

/** True when live Razorpay keys are set; otherwise the app runs in test mode. */
export function isRazorpayConfigured(): boolean {
  return !!env.RAZORPAY_KEY_ID && !!env.RAZORPAY_KEY_SECRET;
}

/**
 * Fake "paid" payments are for local development only. Staging and production
 * without Razorpay keys must fail loudly — otherwise the app skips the checkout
 * and shows "booking confirmed" for a payment that never happened.
 */
export function canSimulatePayments(): boolean {
  return !isRazorpayConfigured() && env.NODE_ENV === 'development';
}

/** Call before creating a payment: throws if there is neither Razorpay nor dev simulation. */
export function assertPaymentsAvailable(): void {
  if (!isRazorpayConfigured() && !canSimulatePayments()) {
    logger.error('Online payment attempted but RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set on this server');
    throw new ApiError(503, 'Online payments are not set up on this server yet. Please pay with cash or try again later.');
  }
}

let client: Razorpay | null = null;

export function razorpay(): Razorpay {
  if (!client) {
    client = new Razorpay({
      key_id: env.RAZORPAY_KEY_ID as string,
      key_secret: env.RAZORPAY_KEY_SECRET as string,
    });
  }
  return client;
}

/** A payment ref that isn't a real Razorpay payment id (test-mode/cash markers). */
function isRealPaymentRef(paymentRef: string | null | undefined): paymentRef is string {
  return !!paymentRef && !paymentRef.startsWith('sim_') && !paymentRef.startsWith('cash_');
}

/**
 * Refunds what was actually paid for a cancelled booking/order. Returns true
 * when it's safe to mark the record REFUNDED — either a real Razorpay refund
 * succeeded, or there was never a real gateway payment to refund (test-mode
 * simulation or cash collected in person), so the REFUNDED flag is just
 * bookkeeping. Returns false only when a real refund was attempted and
 * genuinely failed — the caller should leave the payment status as-is (still
 * PAID/PARTIAL) so a cancelled-but-unrefunded record stays visibly flagged
 * for manual follow-up, instead of silently claiming money moved when it didn't.
 */
export async function refundPayment(paymentRef: string | null | undefined, amountMinor: number): Promise<boolean> {
  if (amountMinor <= 0) return true;
  if (!isRealPaymentRef(paymentRef) || !isRazorpayConfigured()) return true;

  try {
    await razorpay().payments.refund(paymentRef, { amount: amountMinor, speed: 'normal' });
    return true;
  } catch (err) {
    logger.error('Razorpay refund failed', { paymentRef, amountMinor, err });
    return false;
  }
}

/**
 * A payment reference starting "sim_" is a fake one from local development. It must
 * never be written to a real booking or order anywhere else.
 */
export function assertRealPaymentRef(paymentRef: string): void {
  if (paymentRef.startsWith('sim_') && env.NODE_ENV !== 'development') {
    logger.error(`Refusing to record simulated payment ${paymentRef} outside development`);
    throw ApiError.internal('Payment could not be recorded.');
  }
}

export type PaymentMode = 'razorpay-test' | 'razorpay-live' | 'simulated-dev' | 'NOT-CONFIGURED';

export function paymentMode(): PaymentMode {
  if (isRazorpayConfigured()) return env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') ? 'razorpay-live' : 'razorpay-test';
  return env.NODE_ENV === 'development' ? 'simulated-dev' : 'NOT-CONFIGURED';
}

/** Called once at boot: shouts about every payment misconfiguration instead of failing quietly later. */
export function logPaymentConfig(): void {
  const mode = paymentMode();
  if (mode === 'NOT-CONFIGURED') {
    logger.error(
      `PAYMENTS NOT CONFIGURED on ${env.NODE_ENV}: set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET. Online bookings will be refused until then.`,
    );
    return;
  }
  if (mode === 'simulated-dev') {
    logger.warn('Razorpay keys not set - online payments are SIMULATED (local development only).');
    return;
  }
  if (env.NODE_ENV === 'production' && mode === 'razorpay-test') {
    logger.error('PRODUCTION is using Razorpay TEST keys - no real money will be collected.');
  }
  if (env.NODE_ENV !== 'production' && mode === 'razorpay-live') {
    logger.error(`${env.NODE_ENV} is using Razorpay LIVE keys - real money can be charged. Use rzp_test_ keys here.`);
  }
  if (!env.RAZORPAY_WEBHOOK_SECRET) {
    logger.warn('RAZORPAY_WEBHOOK_SECRET not set - payments that finish after the app closes are confirmed by the app only.');
  }
}
