import { Router } from 'express';
import { Role } from '@prisma/client';
import { validate } from '@/middlewares/validate';
import { requireAuth, requireRole } from '@/middlewares/auth.middleware';
import { requireNotBlocked } from '@/middlewares/requireNotBlocked';
import { authLimiter, emailCodeLimiter } from '@/middlewares/rateLimit';
import { imageUpload } from '@/middlewares/upload';
import { providerController } from './provider.controller';
import {
  createProviderSchema,
  updateProviderSchema,
  setHoursSchema,
  setDateHourSchema,
  setImagesSchema,
} from './provider.validation';
import { serviceController } from '@/modules/service/service.controller';
import { createServiceSchema, updateServiceSchema } from '@/modules/service/service.validation';
import { productController } from '@/modules/product/product.controller';
import {
  createProductSchema,
  updateProductSchema,
  adjustStockSchema,
  setStockStatusSchema,
} from '@/modules/product/product.validation';
import { orderController } from '@/modules/order/order.controller';
import { updateOrderStatusSchema } from '@/modules/order/order.validation';
import {
  decideRefundSchema,
  updateBookingStatusSchema,
} from '@/modules/booking/booking.validation';
import { reviewController } from '@/modules/review/review.controller';
import { replyToReviewSchema } from '@/modules/review/review.validation';
import { couponController } from '@/modules/coupon/coupon.controller';
import { createCouponSchema, updateCouponSchema } from '@/modules/coupon/coupon.validation';
import { commissionController } from '@/modules/commission/commission.controller';
import { earningsQuerySchema } from '@/modules/commission/commission.validation';
import { authController } from '@/modules/auth/auth.controller';
import {
  loginSchema,
  registerSchema,
  sendEmailCodeSchema,
  verifyEmailCodeSchema,
  requestPasswordResetSchema,
  resetPasswordSchema,
} from '@/modules/auth/auth.validation';

/**
 * Provider-facing API (used by the web business dashboard).
 * Mounted at /provider. `:id` is the business id.
 *
 * Provider accounts are independent from customer accounts (separate rows,
 * unique per (email, role)). Auth here only ever creates/authenticates
 * PROVIDER accounts; the business routes require that PROVIDER role.
 */
export const providerRoutes = Router();

// Provider auth (public) — rate-limited, same as customer auth.
providerRoutes.post(
  '/auth/email/send-code',
  emailCodeLimiter,
  validate(sendEmailCodeSchema),
  authController.sendEmailCodeProvider,
);
providerRoutes.post(
  '/auth/email/verify-code',
  emailCodeLimiter,
  validate(verifyEmailCodeSchema),
  authController.verifyEmailCodeProvider,
);
providerRoutes.post(
  '/auth/register',
  authLimiter,
  validate(registerSchema),
  authController.registerProvider,
);
providerRoutes.post(
  '/auth/login',
  authLimiter,
  validate(loginSchema),
  authController.loginProvider,
);
providerRoutes.post(
  '/auth/forgot-password',
  authLimiter,
  validate(requestPasswordResetSchema),
  authController.requestPasswordResetProvider,
);
providerRoutes.post(
  '/auth/reset-password',
  authLimiter,
  validate(resetPasswordSchema),
  authController.resetPasswordProvider,
);

// Everything below requires a logged-in PROVIDER.
providerRoutes.use(requireAuth, requireRole(Role.PROVIDER), requireNotBlocked);

// Single-image upload (product photos) — returns the hosted URL.
providerRoutes.post('/uploads/image', imageUpload.single('image'), providerController.uploadImage);

// Earnings after the platform's commission, plus what's owed to / by the provider
providerRoutes.get('/earnings', validate(earningsQuerySchema), commissionController.earnings);

// Home dashboard — bookings across every owned business
providerRoutes.get('/bookings', providerController.listAllBookings);

// Store orders across every owned business (management)
providerRoutes.get('/orders', orderController.listForProvider);
providerRoutes.patch(
  '/orders/:orderId',
  validate(updateOrderStatusSchema),
  orderController.updateStatus,
);
providerRoutes.post('/orders/:orderId/collect', orderController.collect);

// Coupons and reviews across every owned business (global pages)
providerRoutes.get('/coupons', couponController.listAllMine);
providerRoutes.get('/reviews', reviewController.listAllMine);
providerRoutes.get('/product-reviews', reviewController.listAllMyProductReviews);

// Businesses
providerRoutes.get('/businesses', providerController.listMine);
providerRoutes.post('/businesses', validate(createProviderSchema), providerController.create);
providerRoutes.get('/businesses/:id', providerController.getMineOne);
providerRoutes.get('/businesses/:id/bookings', providerController.listBookings);
providerRoutes.patch(
  '/businesses/:id/bookings/:bookingId',
  validate(updateBookingStatusSchema),
  providerController.updateBooking,
);
providerRoutes.post(
  '/businesses/:id/bookings/:bookingId/refund',
  validate(decideRefundSchema),
  providerController.decideBookingRefund,
);
providerRoutes.post(
  '/businesses/:id/bookings/:bookingId/collect',
  providerController.collectBookingPayment,
);
providerRoutes.get('/businesses/:id/reviews', reviewController.listForOwner);
providerRoutes.patch(
  '/businesses/:id/reviews/:reviewId/reply',
  validate(replyToReviewSchema),
  reviewController.reply,
);
providerRoutes.patch(
  '/businesses/:id/products/:productId/reviews/:reviewId/reply',
  validate(replyToReviewSchema),
  reviewController.replyToProduct,
);
providerRoutes.patch('/businesses/:id', validate(updateProviderSchema), providerController.update);
providerRoutes.post('/businesses/:id/resubmit', providerController.resubmit);
providerRoutes.delete('/businesses/:id', providerController.remove);
providerRoutes.put('/businesses/:id/hours', validate(setHoursSchema), providerController.setHours);

// Date-specific hour overrides
providerRoutes.get('/businesses/:id/date-hours', providerController.listDateHours);
providerRoutes.put(
  '/businesses/:id/date-hours',
  validate(setDateHourSchema),
  providerController.setDateHour,
);
providerRoutes.delete('/businesses/:id/date-hours/:date', providerController.deleteDateHour);
providerRoutes.post(
  '/businesses/:id/images',
  imageUpload.array('images', 8),
  providerController.uploadImages,
);
// Reorder / set cover / remove — replaces the ordered gallery list.
providerRoutes.put(
  '/businesses/:id/images',
  validate(setImagesSchema),
  providerController.setImages,
);

// Services within a business
providerRoutes.post(
  '/businesses/:id/services',
  validate(createServiceSchema),
  serviceController.create,
);
providerRoutes.patch(
  '/businesses/:id/services/:serviceId',
  validate(updateServiceSchema),
  serviceController.update,
);
providerRoutes.delete('/businesses/:id/services/:serviceId', serviceController.remove);

// Products within a STORE business (catalog management)
providerRoutes.get('/businesses/:id/products', productController.list);
providerRoutes.post(
  '/businesses/:id/products',
  validate(createProductSchema),
  productController.create,
);
providerRoutes.patch(
  '/businesses/:id/products/:productId',
  validate(updateProductSchema),
  productController.update,
);
providerRoutes.delete('/businesses/:id/products/:productId', productController.remove);
// Manual stock change (offline sale, restock, damaged/lost) — separate from
// the full product edit form.
providerRoutes.patch(
  '/businesses/:id/products/:productId/stock',
  validate(adjustStockSchema),
  productController.adjustStock,
);
// Stock change history (manual adjustments + mark out of stock), newest first.
providerRoutes.get('/businesses/:id/stock-adjustments', productController.listStockAdjustments);
// Quick in/out-of-stock flip for a made-to-order (unlimitedStock) product.
providerRoutes.patch(
  '/businesses/:id/products/:productId/availability',
  validate(setStockStatusSchema),
  productController.setStockStatus,
);

// Discount coupons within a business
providerRoutes.get('/businesses/:id/coupons', couponController.list);
providerRoutes.post(
  '/businesses/:id/coupons',
  validate(createCouponSchema),
  couponController.create,
);
providerRoutes.patch(
  '/businesses/:id/coupons/:couponId',
  validate(updateCouponSchema),
  couponController.update,
);
providerRoutes.delete('/businesses/:id/coupons/:couponId', couponController.remove);
