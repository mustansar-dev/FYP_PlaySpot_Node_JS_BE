import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { paisaToPKR } from '../bookings/service.js';

export const paymentDetailsInclude = {
  user: { select: { id: true, name: true } },
  contribution: {
    include: {
      bookingParticipant: {
        include: {
          user: { select: { id: true, name: true } },
          booking: {
            include: {
              venue: { select: { id: true, name: true, vendorProfile: { select: { ownerUserId: true } } } },
              court: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
  },
  booking: {
    include: {
      venue: { select: { id: true, name: true, vendorProfile: { select: { ownerUserId: true } } } },
      court: { select: { id: true, name: true } },
    },
  },
  tournamentParticipant: {
    include: {
      tournament: {
        include: {
          venue: { select: { id: true, name: true, city: true, vendorProfile: { select: { ownerUserId: true } } } },
          organizer: { select: { id: true, name: true } },
        },
      },
    },
  },
  receipts: { orderBy: { submittedAt: 'desc' as const } },
} satisfies Prisma.PaymentInclude;

export type PaymentDetails = Prisma.PaymentGetPayload<{ include: typeof paymentDetailsInclude }>;

export function relatedBooking(payment: PaymentDetails) {
  return payment.booking ?? payment.contribution?.bookingParticipant.booking ?? null;
}

export function relatedTournament(payment: PaymentDetails) {
  return payment.tournamentParticipant?.tournament ?? null;
}

export function paymentDto(payment: PaymentDetails, includeCheckoutUrl = false) {
  return {
    id: payment.id,
    bookingId: payment.bookingId ?? payment.contribution?.bookingParticipant.bookingId ?? null,
    tournamentId: payment.tournamentParticipant?.tournament.id ?? null,
    tournamentParticipantId: payment.tournamentParticipantId,
    contributionId: payment.contributionId,
    method: payment.method,
    provider: payment.provider,
    environment: payment.environment,
    purpose: payment.purpose,
    status: payment.status,
    amountPaisa: payment.amountPaisa,
    amountPKR: paisaToPKR(payment.amountPaisa),
    currency: payment.currency,
    providerReference: payment.providerReference,
    ...(includeCheckoutUrl ? { checkoutUrl: payment.checkoutUrl } : {}),
    simulation: payment.provider === 'DEVELOPMENT_MOCK',
    settledAt: payment.settledAt?.toISOString() ?? null,
    refundedAt: payment.refundedAt?.toISOString() ?? null,
    refundMethod: payment.refundMethod ?? null,
    refundReference: payment.refundReference ?? null,
    receipts: payment.receipts.map(receipt => ({
      id: receipt.id,
      fileName: receipt.fileName,
      mimeType: receipt.mimeType,
      sizeBytes: receipt.sizeBytes,
      status: receipt.status,
      submittedAt: receipt.submittedAt.toISOString(),
      reviewedAt: receipt.reviewedAt?.toISOString() ?? null,
      rejectionReason: receipt.rejectionReason,
    })),
    createdAt: payment.createdAt.toISOString(),
  };
}

export async function reconcileBookingPaymentState(tx: Prisma.TransactionClient, bookingId: string): Promise<void> {
  const booking = await tx.booking.findUnique({
    where: { id: bookingId }, select: { id: true, status: true, totalPaisa: true, paymentStatus: true },
  });
  if (!booking) return;

  // An interactive transaction uses one PostgreSQL connection. Keep its queries sequential;
  // issuing these concurrently makes node-postgres queue client.query() calls on that connection.
  const contributions = await tx.paymentContribution.findMany({
    where: { bookingParticipant: { bookingId } }, select: { amountDuePaisa: true, amountPaidPaisa: true },
  });
  const directPayments = await tx.payment.findMany({ where: { bookingId }, select: { status: true, amountPaisa: true } });
  const allPayments = await tx.payment.findMany({
    where: { contribution: { bookingParticipant: { bookingId } } }, select: { status: true },
  });

  const contributionPaid = contributions.reduce((sum, contribution) => sum + contribution.amountPaidPaisa, 0);
  const directPaid = directPayments.reduce((sum, payment) => sum + (payment.status === 'SUCCEEDED' ? payment.amountPaisa : 0), 0);
  const paidPaisa = contributionPaid + directPaid;
  const statuses = [...directPayments.map(payment => payment.status), ...allPayments.map(payment => payment.status)];
  const dueAtVenue = statuses.includes('DUE_AT_VENUE');
  const hasOpenPayment = statuses.some(status => ['PENDING', 'PROCESSING', 'AWAITING_TRANSFER', 'PROOF_SUBMITTED'].includes(status));
  const hasRejectedOrFailed = statuses.some(status => ['FAILED', 'REJECTED', 'CANCELLED', 'EXPIRED'].includes(status));

  if (booking.status === 'CANCELLED' || booking.status === 'EXPIRED') {
    const paymentStatus = paidPaisa > 0 ? 'REFUND_PENDING' : booking.paymentStatus;
    if (paymentStatus !== booking.paymentStatus) await tx.booking.update({ where: { id: bookingId }, data: { paymentStatus } });
    return;
  }
  if (booking.totalPaisa === 0 || paidPaisa >= booking.totalPaisa) {
    await tx.booking.update({ where: { id: bookingId }, data: { status: 'CONFIRMED', paymentStatus: 'PAID', holdExpiresAt: null } });
    return;
  }
  if (dueAtVenue) {
    await tx.booking.update({ where: { id: bookingId }, data: {
      status: 'CONFIRMED', paymentStatus: paidPaisa > 0 ? 'PARTIALLY_PAID' : 'DUE_AT_VENUE', holdExpiresAt: null,
    } });
    return;
  }
  if (paidPaisa > 0) {
    await tx.booking.update({ where: { id: bookingId }, data: {
      status: booking.status === 'CONFIRMED' ? 'CONFIRMED' : 'PENDING_PAYMENT',
      paymentStatus: 'PARTIALLY_PAID',
    } });
    return;
  }
  await tx.booking.update({ where: { id: bookingId }, data: {
    paymentStatus: hasOpenPayment ? 'PENDING' : hasRejectedOrFailed ? 'FAILED' : 'PENDING',
  } });
}

export async function markContributionPaid(tx: Prisma.TransactionClient, payment: {
  contributionId: string | null; bookingId: string | null; amountPaisa: number;
}): Promise<string | null> {
  if (!payment.contributionId) return payment.bookingId;
  const contribution = await tx.paymentContribution.findUnique({
    where: { id: payment.contributionId },
    include: { bookingParticipant: { select: { id: true, bookingId: true, userId: true } } },
  });
  if (!contribution) return null;
  const remaining = contribution.amountDuePaisa - contribution.amountPaidPaisa;
  if (payment.amountPaisa > remaining) throw new Error('PAYMENT_CONTRIBUTION_OVERPAYMENT');
  const amountPaidPaisa = contribution.amountPaidPaisa + payment.amountPaisa;
  const status = amountPaidPaisa >= contribution.amountDuePaisa ? 'PAID' as const : 'PARTIALLY_PAID' as const;
  await tx.paymentContribution.update({ where: { id: contribution.id }, data: { amountPaidPaisa, status } });
  await tx.bookingParticipant.update({ where: { id: contribution.bookingParticipant.id }, data: { paymentStatus: status } });
  const room = await tx.gameRoom.findUnique({ where: { bookingId: contribution.bookingParticipant.bookingId }, select: { id: true } });
  if (room) await tx.gameRoomShare.updateMany({
    where: { gameRoomId: room.id, userId: contribution.bookingParticipant.userId },
    data: { status: status === 'PAID' ? 'PAID' : 'PENDING' },
  });
  return contribution.bookingParticipant.bookingId;
}

export async function transitionPaymentInTransaction(tx: Prisma.TransactionClient, input: {
  paymentId: string;
  newStatus: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'EXPIRED' | 'REJECTED';
  actorUserId: string | null;
  reason: string;
  now?: Date;
  /** Supply only when this transaction has already locked and loaded this payment. */
  lockedPayment?: PaymentDetails;
}): Promise<{ payment: PaymentDetails; changed: boolean; notification: PaymentNotificationDraft | null }> {
  let current = input.lockedPayment;
  if (!current) {
    await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "payments" WHERE "id" = ${input.paymentId}::uuid FOR UPDATE`);
    current = await tx.payment.findUnique({ where: { id: input.paymentId }, include: paymentDetailsInclude }) ?? undefined;
  }
  if (!current) throw new Error('PAYMENT_NOT_FOUND');
  if (current.status === input.newStatus || ['SUCCEEDED', 'REFUNDED', 'REFUND_PENDING'].includes(current.status)) {
    return { payment: current, changed: false, notification: null };
  }

  const successTransition = input.newStatus === 'SUCCEEDED';
  const allowedFrom = successTransition
    ? ['PENDING', 'PROCESSING', 'DUE_AT_VENUE', 'AWAITING_TRANSFER', 'PROOF_SUBMITTED', 'EXPIRED']
    : ['PENDING', 'PROCESSING', 'AWAITING_TRANSFER', 'PROOF_SUBMITTED'];
  if (!allowedFrom.includes(current.status)) throw new Error('PAYMENT_STATE_TRANSITION_INVALID');

  const now = input.now ?? new Date();
  const payment = await tx.payment.update({
    where: { id: current.id },
    data: { status: input.newStatus, ...(successTransition ? { settledAt: now } : {}) },
  });
  await tx.paymentStatusAudit.create({ data: {
    paymentId: current.id, actorUserId: input.actorUserId, previousStatus: current.status,
    newStatus: input.newStatus, amountPaisa: current.amountPaisa, reason: input.reason,
  } });

  const booking = relatedBooking(current);
  if (successTransition) {
    await markContributionPaid(tx, { contributionId: current.contributionId, bookingId: current.bookingId, amountPaisa: current.amountPaisa });
  } else if (current.contributionId) {
    const contribution = await tx.paymentContribution.findUnique({
      where: { id: current.contributionId },
      include: { bookingParticipant: { select: { id: true } } },
    });
    if (contribution) {
      const contributionStatus = contribution.amountPaidPaisa > 0 ? 'PARTIALLY_PAID' as const : 'FAILED' as const;
      await tx.paymentContribution.update({ where: { id: contribution.id }, data: { status: contributionStatus } });
      await tx.bookingParticipant.update({ where: { id: contribution.bookingParticipant.id }, data: { paymentStatus: contributionStatus } });
    }
  }

  if (current.tournamentParticipantId) {
    await tx.tournamentParticipant.update({
      where: { id: current.tournamentParticipantId },
      data: { paymentStatus: successTransition ? 'PAID' : 'FAILED' },
    });
  }

  const bookingId = booking?.id ?? current.bookingId;
  if (bookingId) await reconcileBookingPaymentState(tx, bookingId);
  const fresh = await tx.payment.findUnique({ where: { id: payment.id }, include: paymentDetailsInclude });
  if (!fresh) throw new Error('PAYMENT_NOT_FOUND');
  const updatedBooking = relatedBooking(fresh);
  const tournament = relatedTournament(fresh);
  const subject = tournament?.title ?? (updatedBooking ? `${updatedBooking.venue.name} - ${updatedBooking.court.name}` : 'your payment');
  const rejectionReason = input.reason.replace(/^VENDOR_REJECTED_BANK_TRANSFER:\s*/, '').slice(0, 420);
  const update = input.newStatus === 'SUCCEEDED'
    ? current.method === 'BANK_TRANSFER'
      ? { kind: 'TRANSFER_APPROVED', title: 'Bank transfer approved', body: `Your bank transfer for ${subject} was approved.` }
      : current.method === 'PAY_AT_VENUE'
        ? { kind: 'VENUE_PAYMENT_CONFIRMED', title: 'Payment confirmed at venue', body: `The venue confirmed your payment for ${subject}.` }
        : { kind: 'PAYMENT_CONFIRMED', title: 'Payment confirmed', body: `Your payment for ${subject} was confirmed.` }
    : input.newStatus === 'REJECTED'
      ? { kind: 'TRANSFER_REJECTED', title: 'Bank transfer receipt rejected', body: `Your receipt for ${subject} was rejected. Reason: ${rejectionReason}` }
      : input.newStatus === 'FAILED'
        ? { kind: 'PAYMENT_FAILED', title: 'Payment failed', body: `Your payment for ${subject} could not be completed. You can review the payment and try again.` }
        : input.newStatus === 'CANCELLED'
          ? { kind: 'PAYMENT_CANCELLED', title: 'Payment cancelled', body: `The payment for ${subject} was cancelled.` }
          : { kind: 'PAYMENT_EXPIRED', title: 'Payment expired', body: `The payment for ${subject} expired before it was completed.` };
  const notification = buildPaymentUpdateNotification(fresh, update);
  return { payment: fresh, changed: true, notification };
}

export const REFUND_METHODS = ['ORIGINAL_METHOD', 'BANK_TRANSFER', 'CASH', 'JAZZCASH', 'EASYPAISA', 'OTHER'] as const;
export type RefundMethod = typeof REFUND_METHODS[number];

const REFUND_METHOD_LABELS: Record<RefundMethod, string> = {
  ORIGINAL_METHOD: 'the original payment method', BANK_TRANSFER: 'bank transfer', CASH: 'cash',
  JAZZCASH: 'JazzCash', EASYPAISA: 'Easypaisa', OTHER: 'the agreed method',
};

export interface CreatedNotification {
  id: string; userId: string; type: string; title: string; body: string; payload: unknown; readAt: Date | null; createdAt: Date;
}

export interface PaymentNotificationDraft {
  userId: string;
  type: 'PAYMENT';
  title: string;
  body: string;
  payload: { kind: string; paymentId: string; bookingId?: string; tournamentId?: string };
}

export function buildPaymentUpdateNotification(payment: PaymentDetails, input: {
  kind: string; title: string; body: string;
}): PaymentNotificationDraft | null {
  if (!payment.userId) return null;
  const booking = relatedBooking(payment);
  const tournament = relatedTournament(payment);
  return {
    userId: payment.userId, type: 'PAYMENT', title: input.title, body: input.body.slice(0, 1000),
    payload: {
      kind: input.kind, paymentId: payment.id,
      ...(booking ? { bookingId: booking.id } : {}),
      ...(tournament ? { tournamentId: tournament.id } : {}),
    },
  };
}

/** Persist after the payment transaction commits; notification storage must not hold up settlement. */
export async function persistPaymentUpdateNotification(prisma: PrismaClient, draft: PaymentNotificationDraft | null): Promise<CreatedNotification | null> {
  if (!draft) return null;
  try {
    return await prisma.notification.create({ data: draft });
  } catch (error) {
    console.error(`[payments:notification] Failed to persist update: ${error instanceof Error ? error.message : 'Unknown error'}`);
    return null;
  }
}

/**
 * Settles one REFUND_PENDING payment: records how the money went back, rolls the refund up to the
 * contribution, game-room seat, tournament team and booking, and tells the player.
 */
export async function completeRefundInTransaction(tx: Prisma.TransactionClient, input: {
  paymentId: string; actorUserId: string | null; method: RefundMethod; reference?: string | null; note?: string | null; now?: Date;
}): Promise<{ payment: PaymentDetails; changed: boolean; notification: CreatedNotification | null }> {
  await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "payments" WHERE "id" = ${input.paymentId}::uuid FOR UPDATE`);
  const current = await tx.payment.findUnique({ where: { id: input.paymentId }, include: paymentDetailsInclude });
  if (!current) throw new Error('PAYMENT_NOT_FOUND');
  if (current.status === 'REFUNDED') return { payment: current, changed: false, notification: null };
  if (current.status !== 'REFUND_PENDING') throw new Error('PAYMENT_REFUND_NOT_PENDING');
  const now = input.now ?? new Date();

  await tx.payment.update({ where: { id: current.id }, data: {
    status: 'REFUNDED', refundedAt: now, refundMethod: input.method, refundReference: input.reference || null,
  } });
  await tx.paymentStatusAudit.create({ data: {
    paymentId: current.id, actorUserId: input.actorUserId, previousStatus: 'REFUND_PENDING', newStatus: 'REFUNDED',
    amountPaisa: current.amountPaisa, reason: (input.note || `REFUNDED_VIA_${input.method}`).slice(0, 500),
  } });

  if (current.contributionId) {
    const contribution = await tx.paymentContribution.findUnique({
      where: { id: current.contributionId },
      include: { bookingParticipant: { select: { id: true, bookingId: true, userId: true } } },
    });
    if (contribution) {
      const stillPending = await tx.payment.count({ where: { contributionId: contribution.id, status: 'REFUND_PENDING' } });
      if (!stillPending) {
        await tx.paymentContribution.update({ where: { id: contribution.id }, data: { status: 'REFUNDED' } });
        await tx.bookingParticipant.update({ where: { id: contribution.bookingParticipant.id }, data: { paymentStatus: 'REFUNDED' } });
        const room = await tx.gameRoom.findUnique({ where: { bookingId: contribution.bookingParticipant.bookingId }, select: { id: true } });
        if (room) await tx.gameRoomShare.updateMany({
          where: { gameRoomId: room.id, userId: contribution.bookingParticipant.userId },
          data: { status: 'REFUNDED' },
        });
      }
    }
  }
  if (current.tournamentParticipantId) {
    const stillPending = await tx.payment.count({ where: { tournamentParticipantId: current.tournamentParticipantId, status: 'REFUND_PENDING' } });
    if (!stillPending) await tx.tournamentParticipant.update({ where: { id: current.tournamentParticipantId }, data: { paymentStatus: 'REFUNDED' } });
  }
  const booking = relatedBooking(current);
  if (booking) {
    const stillPending = await tx.payment.count({ where: {
      status: 'REFUND_PENDING',
      OR: [{ bookingId: booking.id }, { contribution: { bookingParticipant: { bookingId: booking.id } } }],
    } });
    if (!stillPending) await tx.booking.update({ where: { id: booking.id }, data: {
      paymentStatus: input.method === 'CASH' ? 'CASH_REFUNDED' : 'REFUNDED',
    } });
  }

  let notification: CreatedNotification | null = null;
  if (current.userId) {
    const tournament = relatedTournament(current);
    const subject = tournament ? tournament.title : booking ? `${booking.venue.name} · ${booking.court.name}` : 'your payment';
    notification = await tx.notification.create({ data: {
      userId: current.userId, type: 'PAYMENT', title: 'Refund completed',
      body: `PKR ${paisaToPKR(current.amountPaisa).toLocaleString('en-PK')} for ${subject} was refunded via ${REFUND_METHOD_LABELS[input.method]}${input.reference ? ` (ref ${input.reference})` : ''}.`,
      payload: {
        kind: 'REFUND_COMPLETED', paymentId: current.id,
        ...(booking ? { bookingId: booking.id } : {}), ...(tournament ? { tournamentId: tournament.id } : {}),
      },
    } });
  }
  const fresh = await tx.payment.findUnique({ where: { id: current.id }, include: paymentDetailsInclude });
  if (!fresh) throw new Error('PAYMENT_NOT_FOUND');
  return { payment: fresh, changed: true, notification };
}

/**
 * The development payment simulator has no real money to return, so its refunds settle at once.
 * Real gateway, bank-transfer and cash refunds stay REFUND_PENDING in the vendor's refund queue.
 */
export async function settleSimulatedRefunds(tx: Prisma.TransactionClient, paymentIds: string[], actorUserId: string | null): Promise<CreatedNotification[]> {
  if (!paymentIds.length) return [];
  const simulated = await tx.payment.findMany({
    where: { id: { in: paymentIds }, provider: 'DEVELOPMENT_MOCK', status: 'REFUND_PENDING' }, select: { id: true },
  });
  const notifications: CreatedNotification[] = [];
  for (const payment of simulated) {
    const result = await completeRefundInTransaction(tx, {
      paymentId: payment.id, actorUserId, method: 'ORIGINAL_METHOD',
      reference: `SIM-${payment.id.slice(0, 8).toUpperCase()}`, note: 'DEVELOPMENT_SIMULATOR_AUTO_REFUND',
    });
    if (result.notification) notifications.push(result.notification);
  }
  return notifications;
}

export function notificationEvent(notification: CreatedNotification) {
  return {
    userId: notification.userId,
    notification: {
      id: notification.id, userId: notification.userId, type: notification.type, title: notification.title,
      body: notification.body, payload: notification.payload,
      readAt: notification.readAt?.toISOString() ?? null, createdAt: notification.createdAt.toISOString(),
    },
  };
}
