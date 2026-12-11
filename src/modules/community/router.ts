import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import multer, { MulterError } from 'multer';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { apiError, apiSuccess } from '../../common/apiResponse.js';
import { HttpError } from '../../common/httpError.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import type { RealtimeHub } from '../../realtime/hub.js';
import type { ObjectStorage } from '../../integrations/storage/supabaseObjectStorage.js';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  markConversationRead,
  messageAttachmentSelect,
  messageDto,
  sendMessage,
  validateAttachment,
} from './chatService.js';
import {
  notificationEvent,
  settleSimulatedRefunds,
  type CreatedNotification,
} from '../payments/service.js';
import {
  timeToMinutes,
  utcInstantToLocal,
  weekdayForDate,
} from '../bookings/schedule.js';
import { paisaToPKR } from '../bookings/service.js';
import {
  leaderboardQuerySchema,
  messageCreateSchema,
  messageListQuerySchema,
  prizePayoutSchema,
  roomCreateSchema,
  roomJoinSchema,
  roomListQuerySchema,
  roomInviteLookupSchema,
  roomUpdateSchema,
  standingsSchema,
  tournamentCompleteSchema,
  tournamentCreateSchema,
  tournamentCancelSchema,
  tournamentJoinSchema,
  tournamentListQuerySchema,
  tournamentRegistrationSchema,
  tournamentUpdateSchema,
} from './schemas.js';

interface CommunityRouterOptions {
  prisma: PrismaClient;
  accessSecret: string;
  realtime: RealtimeHub;
  attachmentStorage?: ObjectStorage;
  onlineProvider?: { provider: 'SAFEPAY' | 'DEVELOPMENT_MOCK'; environment: 'SANDBOX' | 'DEVELOPMENT' };
}

function invalid(
  response: Response,
  issues: { path: PropertyKey[]; message: string }[],
): void {
  response.status(400).json(
    apiError(
      'VALIDATION_ERROR',
      'The request is invalid.',
      issues.map(issue => ({
        field: issue.path.join('.'),
        message: issue.message,
      })),
    ),
  );
}

function routeId(request: Request, name: string): string {
  const raw = request.params[name];
  const id = Array.isArray(raw) ? raw[0] : raw;
  if (
    !id ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    )
  ) {
    throw new HttpError(400, 'INVALID_ID', `${name} must be a UUID.`);
  }
  return id;
}

/**
 * An upcoming tournament becomes ACTIVE once its start time passes and stops taking registrations.
 * Only the organizing vendor can move it to COMPLETED (or CANCELLED).
 */
export async function syncTournamentStatuses(
  prisma: Pick<PrismaClient, 'tournament'>,
  now = new Date(),
): Promise<number> {
  const result = await prisma.tournament.updateMany({
    where: { status: 'UPCOMING', startsAt: { lte: now } },
    data: { status: 'ACTIVE', registrationOpen: false },
  });
  return result.count;
}

function hashInvite(code: string): Buffer {
  return createHash('sha256').update(code).digest();
}
function inviteMatches(code: string, storedHash: string | null): boolean {
  if (!storedHash) return false;
  const candidate = hashInvite(code);
  let stored: Buffer;
  try {
    stored = Buffer.from(storedHash, 'hex');
  } catch {
    return false;
  }
  return (
    stored.length === candidate.length && timingSafeEqual(stored, candidate)
  );
}

function sharesForMembers(
  totalCostPaisa: number,
  members: Array<{ userId: string; seatIndex: number }>,
  organizerUserId: string,
  organizerStatus: 'DUE_AT_VENUE' | 'PENDING' = 'DUE_AT_VENUE',
) {
  const ordered = [...members].sort((left, right) => left.seatIndex - right.seatIndex);
  const base = ordered.length ? Math.floor(totalCostPaisa / ordered.length) : 0;
  const remainder = ordered.length ? totalCostPaisa % ordered.length : 0;
  return ordered.map((member, index) => ({
    seatIndex: member.seatIndex,
    amountPaisa: base + (index < remainder ? 1 : 0),
    userId: member.userId,
    status: base + (index < remainder ? 1 : 0) === 0
      ? 'PAID' as const
      : member.userId === organizerUserId
        ? organizerStatus
        : 'UNPAID' as const,
  }));
}

function roomPaymentIsLocked(payment: {
  status: string;
  method: string;
  providerReference: string | null;
  checkoutUrl: string | null;
  receipts: Array<{ status: string }>;
}) {
  return ['PROCESSING', 'PROOF_SUBMITTED', 'SUCCEEDED', 'REFUND_PENDING', 'REFUNDED'].includes(payment.status)
    || (payment.method === 'ONLINE' && payment.status === 'PENDING' && Boolean(payment.providerReference || payment.checkoutUrl))
    || payment.receipts.some(receipt => ['SUBMITTED', 'APPROVED'].includes(receipt.status));
}

/** Re-split a room reservation across the players who are actually in the room. */
async function redistributeRoomShares(tx: Prisma.TransactionClient, input: {
  roomId: string; bookingId: string; totalCostPaisa: number; organizerUserId: string;
  members: Array<{ userId: string; seatIndex: number }>;
}) {
  if (input.totalCostPaisa <= 0 || !input.members.length) return;
  await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT payment."id"
    FROM "payments" AS payment
    INNER JOIN "payment_contributions" AS contribution ON contribution."id" = payment."contribution_id"
    INNER JOIN "booking_participants" AS participant ON participant."id" = contribution."booking_participant_id"
    WHERE participant."booking_id" = ${input.bookingId}::uuid
    FOR UPDATE OF payment
  `);
  await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT contribution."id"
    FROM "payment_contributions" AS contribution
    INNER JOIN "booking_participants" AS participant ON participant."id" = contribution."booking_participant_id"
    WHERE participant."booking_id" = ${input.bookingId}::uuid
    FOR UPDATE OF contribution, participant
  `);
  const participants = await tx.bookingParticipant.findMany({
    where: { bookingId: input.bookingId },
    include: { contribution: { include: { payments: { orderBy: { createdAt: 'desc' }, include: { receipts: { select: { status: true } } } } } } },
  });
  if (participants.some(participant => participant.contribution && (
    participant.contribution.amountPaidPaisa > 0
    || participant.contribution.payments.some(roomPaymentIsLocked)
  ))) {
    throw new HttpError(
      409,
      'ROOM_SHARES_LOCKED',
      'A room player has started or completed payment. The shares are locked, so the room roster cannot change.',
    );
  }
  const participantByUser = new Map(participants.map(participant => [participant.userId, participant]));
  const shares = sharesForMembers(input.totalCostPaisa, input.members, input.organizerUserId);
  const allocations = shares.map(share => {
    const participant = participantByUser.get(share.userId);
    if (!participant?.contribution) {
      throw new HttpError(409, 'ROOM_CONTRIBUTION_NOT_READY', 'A room player contribution could not be updated. Refresh the room and try again.');
    }
    const activePayments = participant.contribution.payments.filter(payment =>
      ['PENDING', 'DUE_AT_VENUE', 'AWAITING_TRANSFER'].includes(payment.status),
    );
    const payment = activePayments[0];
    const paymentStatus = payment?.status === 'DUE_AT_VENUE' ? 'DUE_AT_VENUE'
      : payment?.status === 'PENDING' || payment?.status === 'AWAITING_TRANSFER' ? 'PENDING'
        : share.status;
    const rejectedPayment = !activePayments.length
      ? participant.contribution.payments.find(item => item.status === 'REJECTED')
      : undefined;
    return { share, participant, activePayments, rejectedPayment, paymentStatus };
  });

  // Keep roster repricing to a handful of statements even for large rooms; these writes
  // run on one interactive transaction connection, so per-player Prisma calls add latency.
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "game_room_shares" ("id", "game_room_id", "seat_index", "user_id", "amount_paisa", "status")
    SELECT gen_random_uuid(), ${input.roomId}::uuid, seat."seat_index", seat."user_id"::uuid,
           seat."amount_paisa", seat."status"::"room_share_status"
    FROM (VALUES ${Prisma.join(allocations.map(({ share, paymentStatus }) => Prisma.sql`
      (${share.seatIndex}::integer, ${share.userId}::uuid, ${share.amountPaisa}::integer, ${paymentStatus}::text)
    `))}) AS seat("seat_index", "user_id", "amount_paisa", "status")
    ON CONFLICT ("game_room_id", "seat_index") DO UPDATE SET
      "user_id" = EXCLUDED."user_id", "amount_paisa" = EXCLUDED."amount_paisa", "status" = EXCLUDED."status"
  `);
  await tx.$executeRaw(Prisma.sql`
    UPDATE "booking_participants" AS participant SET "share_paisa" = allocation."amount_paisa"
    FROM (VALUES ${Prisma.join(allocations.map(({ share, participant }) => Prisma.sql`
      (${participant.id}::uuid, ${share.amountPaisa}::integer)
    `))}) AS allocation("participant_id", "amount_paisa")
    WHERE participant."id" = allocation."participant_id"
  `);
  await tx.$executeRaw(Prisma.sql`
    UPDATE "payment_contributions" AS contribution SET "amount_due_paisa" = allocation."amount_paisa"
    FROM (VALUES ${Prisma.join(allocations.map(({ share, participant }) => Prisma.sql`
      (${participant.contribution!.id}::uuid, ${share.amountPaisa}::integer)
    `))}) AS allocation("contribution_id", "amount_paisa")
    WHERE contribution."id" = allocation."contribution_id"
  `);
  const paymentAllocations = allocations.flatMap(({ share, activePayments, rejectedPayment }) =>
    [...activePayments, ...(rejectedPayment ? [rejectedPayment] : [])]
      .map(payment => ({ paymentId: payment.id, amountPaisa: share.amountPaisa })),
  );
  if (paymentAllocations.length) await tx.$executeRaw(Prisma.sql`
    UPDATE "payments" AS payment SET "amount_paisa" = allocation."amount_paisa"
    FROM (VALUES ${Prisma.join(paymentAllocations.map(allocation => Prisma.sql`
      (${allocation.paymentId}::uuid, ${allocation.amountPaisa}::integer)
    `))}) AS allocation("payment_id", "amount_paisa")
    WHERE payment."id" = allocation."payment_id"
  `);
}

function assertTournamentCourtSchedule(
  court: {
    hourlyPricePaisa: number;
    slotDurationMinutes: number;
    openingTime: string;
    closingTime: string;
    availableDays: string[];
    venue: { timeZone: string };
  },
  startsAt: Date,
  endsAt: Date,
): number {
  const localStart = utcInstantToLocal(startsAt, court.venue.timeZone);
  const localEnd = utcInstantToLocal(endsAt, court.venue.timeZone);
  const startMinute = localStart ? timeToMinutes(localStart.time) : undefined;
  const endMinute = localEnd ? timeToMinutes(localEnd.time) : undefined;
  const opening = timeToMinutes(court.openingTime);
  const closing = timeToMinutes(court.closingTime);
  const weekday = localStart ? weekdayForDate(localStart.date) : undefined;
  const dayIsOpen = Boolean(
    weekday &&
      court.availableDays.some(
        day => day.slice(0, 3).toLowerCase() === weekday.toLowerCase(),
      ),
  );
  const duration = (endsAt.getTime() - startsAt.getTime()) / 60_000;
  if (
    !localStart ||
    !localEnd ||
    localStart.date !== localEnd.date ||
    startMinute === undefined ||
    endMinute === undefined ||
    opening === undefined ||
    closing === undefined ||
    !dayIsOpen ||
    startMinute < opening ||
    endMinute > closing ||
    endMinute <= startMinute ||
    (startMinute - opening) % court.slotDurationMinutes !== 0 ||
    duration % court.slotDurationMinutes !== 0
  ) {
    throw new HttpError(
      409,
      'TOURNAMENT_COURT_SLOT_CLOSED',
      'The tournament time does not fit every selected court schedule.',
    );
  }
  return Math.round((court.hourlyPricePaisa * duration) / 60);
}

function assertRoomCourtSchedule(
  court: {
    slotDurationMinutes: number;
    openingTime: string;
    closingTime: string;
    availableDays: string[];
    venue: { timeZone: string };
  },
  startsAt: Date,
  endsAt: Date,
): void {
  try {
    assertTournamentCourtSchedule(
      { ...court, hourlyPricePaisa: 0 },
      startsAt,
      endsAt,
    );
  } catch {
    throw new HttpError(
      409,
      'ROOM_SLOT_CLOSED',
      'The new room time does not fit the court operating schedule.',
    );
  }
}

/** Two writers racing for one court slot hit the bookings exclusion constraint; report it as a clash. */
function mapScheduleConflict(error: unknown): unknown {
  let candidate: unknown = error;
  for (
    let depth = 0;
    depth < 4 && typeof candidate === 'object' && candidate !== null;
    depth += 1
  ) {
    const record = candidate as Record<string, unknown>;
    if (
      record.code === '23P01' ||
      (typeof record.message === 'string' &&
        record.message.includes('bookings_no_active_court_overlap'))
    ) {
      return new HttpError(
        409,
        'COURT_TIME_UNAVAILABLE',
        'That court time was just taken. Choose another time.',
      );
    }
    candidate = record.cause ?? record.meta;
  }
  return error;
}

/** Tournament court reservations finish with the tournament; they stay on the calendar as completed. */
async function completeTournamentReservations(
  tx: Prisma.TransactionClient,
  tournamentId: string,
): Promise<void> {
  await tx.booking.updateMany({
    where: { tournamentId, source: 'TOURNAMENT', status: 'CONFIRMED' },
    data: { status: 'COMPLETED' },
  });
}

function roomDto(room: {
  id: string;
  title: string;
  locationLabel: string;
  startsAt: Date;
  endsAt: Date;
  timeZone: string;
  visibility: string;
  capacity: number;
  totalCostPaisa: number;
  perPlayerSharePaisa: number;
  paymentMode: string;
  status: string;
  createdAt: Date;
  organizerUserId: string;
  sport: { id: string; name: string; code: string };
  bookingId: string | null;
  venue: {
    id: string;
    name: string;
    city: string;
    vendorProfile: { ownerUserId: string };
  } | null;
  court: { id: string; name: string } | null;
  members: Array<{
    userId: string;
    role: string;
    seatIndex: number;
    user: { id: string; name: string };
  }>;
  shares?: Array<{
    id: string;
    userId: string | null;
    seatIndex: number;
    amountPaisa: number;
    status: string;
  }>;
}) {
  const shareBySeat = new Map(
    (room.shares ?? []).map(share => [share.seatIndex, share]),
  );
  return {
    id: room.id,
    title: room.title,
    locationLabel: room.locationLabel,
    startsAt: room.startsAt.toISOString(),
    endsAt: room.endsAt.toISOString(),
    timeZone: room.timeZone,
    visibility: room.visibility,
    capacity: room.capacity,
    memberCount: room.members.length,
    totalCostPaisa: room.totalCostPaisa,
    perPlayerSharePaisa: room.perPlayerSharePaisa,
    paymentMode: room.paymentMode,
    status: room.status,
    organizerUserId: room.organizerUserId,
    bookingId: room.bookingId,
    sport: room.sport,
    venue: room.venue
      ? { id: room.venue.id, name: room.venue.name, city: room.venue.city }
      : null,
    vendorUserId: room.venue?.vendorProfile.ownerUserId ?? null,
    court: room.court,
    members: room.members.map(member => {
      const share = shareBySeat.get(member.seatIndex);
      return {
        userId: member.userId,
        name: member.user.name,
        role: member.role,
        seatIndex: member.seatIndex,
        sharePaisa: share?.amountPaisa ?? room.perPlayerSharePaisa,
        sharePKR: paisaToPKR(share?.amountPaisa ?? room.perPlayerSharePaisa),
        paymentStatus: (share?.status ?? 'UNPAID')
          .toLowerCase()
          .replaceAll('_', '-'),
      };
    }),
    paymentShares: (room.shares ?? []).filter(share => share.userId !== null).map(share => ({
      id: share.id,
      seatIndex: share.seatIndex,
      userId: share.userId,
      amountPaisa: share.amountPaisa,
      amountPKR: paisaToPKR(share.amountPaisa),
      status: share.status.toLowerCase().replaceAll('_', '-'),
    })),
    createdAt: room.createdAt.toISOString(),
  };
}

const roomInclude = {
  sport: { select: { id: true, name: true, code: true } },
  venue: {
    select: {
      id: true,
      name: true,
      city: true,
      vendorProfile: { select: { ownerUserId: true } },
    },
  },
  court: { select: { id: true, name: true } },
  members: {
    include: { user: { select: { id: true, name: true } } },
    orderBy: { seatIndex: 'asc' as const },
  },
  shares: { orderBy: { seatIndex: 'asc' as const } },
} satisfies Prisma.GameRoomInclude;

async function releaseRoomSeat(
  tx: Prisma.TransactionClient,
  input: {
    roomId: string;
    bookingId: string | null;
    userId: string;
    actorUserId: string;
  },
): Promise<void> {
  if (input.bookingId) {
    const participant = await tx.bookingParticipant.findUnique({
      where: {
        bookingId_userId: { bookingId: input.bookingId, userId: input.userId },
      },
      include: { contribution: true },
    });
    if (participant?.contribution) {
      if (participant.contribution.amountPaidPaisa > 0) {
        throw new HttpError(
          409,
          'ROOM_SHARE_REFUND_REQUIRED',
          'This player has paid their share. A vendor must record any refund before the seat can be released.',
        );
      }
      const payments = await tx.payment.findMany({
        where: {
          contributionId: participant.contribution.id,
          status: {
            in: [
              'PENDING',
              'PROCESSING',
              'DUE_AT_VENUE',
              'AWAITING_TRANSFER',
              'PROOF_SUBMITTED',
            ],
          },
        },
        select: { id: true, status: true, amountPaisa: true },
      });
      if (payments.length) {
        await tx.payment.updateMany({
          where: { id: { in: payments.map(payment => payment.id) } },
          data: { status: 'CANCELLED' },
        });
        await tx.paymentStatusAudit.createMany({
          data: payments.map(payment => ({
            paymentId: payment.id,
            actorUserId: input.actorUserId,
            previousStatus: payment.status,
            newStatus: 'CANCELLED' as const,
            amountPaisa: payment.amountPaisa,
            reason: 'GAME_ROOM_SEAT_RELEASED',
          })),
        });
      }
      await tx.paymentContribution.update({
        where: { id: participant.contribution.id },
        data: { amountDuePaisa: 0, status: 'FAILED' },
      });
      await tx.bookingParticipant.update({
        where: { id: participant.id },
        data: { sharePaisa: 0, paymentStatus: 'FAILED' },
      });
    }
  }
  await tx.gameRoomShare.updateMany({
    where: {
      gameRoomId: input.roomId,
      userId: input.userId,
      status: { not: 'PAID' },
    },
    data: { userId: null, status: 'OPEN' },
  });
}

async function cancelRoomBooking(
  tx: Prisma.TransactionClient,
  input: { bookingId: string; actorUserId: string; now: Date },
): Promise<CreatedNotification[]> {
  await tx.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`SELECT "id" FROM "bookings" WHERE "id" = ${input.bookingId}::uuid FOR UPDATE`,
  );
  const booking = await tx.booking.findUnique({
    where: { id: input.bookingId },
    select: { id: true, status: true },
  });
  if (!booking || ['CANCELLED', 'EXPIRED'].includes(booking.status)) return [];
  const payments = await tx.payment.findMany({
    where: {
      OR: [
        { bookingId: input.bookingId },
        {
          contribution: { bookingParticipant: { bookingId: input.bookingId } },
        },
      ],
      status: { notIn: ['CANCELLED', 'EXPIRED', 'REFUNDED', 'REFUND_PENDING'] },
    },
    select: { id: true, status: true, amountPaisa: true },
  });
  const refunded = payments.some(payment => payment.status === 'SUCCEEDED');
  const pending = payments.filter(payment => payment.status !== 'SUCCEEDED');
  const succeeded = payments.filter(payment => payment.status === 'SUCCEEDED');
  if (pending.length) {
    await tx.payment.updateMany({
      where: { id: { in: pending.map(payment => payment.id) } },
      data: { status: 'CANCELLED' },
    });
    await tx.paymentStatusAudit.createMany({
      data: pending.map(payment => ({
        paymentId: payment.id,
        actorUserId: input.actorUserId,
        previousStatus: payment.status,
        newStatus: 'CANCELLED' as const,
        amountPaisa: payment.amountPaisa,
        reason: 'GAME_ROOM_CANCELLED',
      })),
    });
  }
  if (succeeded.length) {
    await tx.payment.updateMany({
      where: { id: { in: succeeded.map(payment => payment.id) } },
      data: { status: 'REFUND_PENDING' },
    });
    await tx.paymentStatusAudit.createMany({
      data: succeeded.map(payment => ({
        paymentId: payment.id,
        actorUserId: input.actorUserId,
        previousStatus: 'SUCCEEDED' as const,
        newStatus: 'REFUND_PENDING' as const,
        amountPaisa: payment.amountPaisa,
        reason: 'GAME_ROOM_CANCELLED_REFUND_REQUIRED',
      })),
    });
  }
  await tx.paymentContribution.updateMany({
    where: {
      bookingParticipant: { bookingId: input.bookingId },
      amountPaidPaisa: { gt: 0 },
    },
    data: { status: 'REFUND_PENDING' },
  });
  await tx.paymentContribution.updateMany({
    where: {
      bookingParticipant: { bookingId: input.bookingId },
      amountPaidPaisa: 0,
    },
    data: { status: 'FAILED' },
  });
  await tx.booking.update({
    where: { id: input.bookingId },
    data: {
      status: 'CANCELLED',
      paymentStatus: refunded ? 'REFUND_PENDING' : 'FAILED',
      cancelledAt: input.now,
      holdExpiresAt: null,
    },
  });
  return settleSimulatedRefunds(
    tx,
    succeeded.map(payment => payment.id),
    input.actorUserId,
  );
}

/**
 * When a tournament with a prize is completed, the winning team's captain becomes the prize recipient
 * and the payout waits in the organizer's queue until they record it.
 */
async function assignTournamentPrize(
  tx: Prisma.TransactionClient,
  tournament: {
    id: string;
    title: string;
    prizePaisa: number;
    prizeStatus: string;
  },
  winnerTeamName: string | null | undefined,
): Promise<CreatedNotification | null> {
  if (!(tournament.prizePaisa > 0) || tournament.prizeStatus === 'PAID')
    return null;
  const winner = winnerTeamName
    ? await tx.tournamentParticipant.findFirst({
        where: {
          tournamentId: tournament.id,
          status: 'REGISTERED',
          teamName: winnerTeamName,
        },
        select: { userId: true },
      })
    : null;
  await tx.tournament.update({
    where: { id: tournament.id },
    data: {
      prizeStatus: 'PENDING',
      prizeRecipientUserId: winner?.userId ?? null,
    },
  });
  if (!winner) return null;
  return tx.notification.create({
    data: {
      userId: winner.userId,
      type: 'TOURNAMENT',
      title: `You won ${tournament.title}!`,
      body: `Congratulations to ${winnerTeamName}. The PKR ${paisaToPKR(
        tournament.prizePaisa,
      ).toLocaleString(
        'en-PK',
      )} prize will be sent by the organizer, and you'll be notified when it is paid.`,
      payload: { kind: 'TOURNAMENT_WON', tournamentId: tournament.id },
    },
  });
}

const conversationInclude = {
  members: {
    include: {
      user: {
        select: { id: true, name: true, role: true, avatarUpdatedAt: true },
      },
    },
  },
  messages: {
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 1,
    include: {
      sender: { select: { id: true, name: true } },
      attachments: { select: { kind: true }, take: 1 },
    },
  },
  venue: {
    select: {
      id: true,
      name: true,
      vendorProfile: { select: { ownerUserId: true } },
    },
  },
  gameRoom: { select: { id: true, visibility: true, status: true } },
  tournament: { select: { id: true, status: true } },
} satisfies Prisma.ConversationInclude;

function conversationDto(
  row: Prisma.ConversationGetPayload<{ include: typeof conversationInclude }>,
  unreadCount = 0,
) {
  const player = row.members.find(member => member.user.role === 'PLAYER');
  const vendor = row.members.find(member => member.user.role === 'VENDOR');
  const lastMessage = row.messages[0];
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
    unreadCount,
    ...(row.venue ? { venueId: row.venue.id, venueName: row.venue.name } : {}),
    vendorUserId:
      row.venue?.vendorProfile.ownerUserId ?? vendor?.user.id ?? null,
    playerUserId: player?.user.id ?? null,
    playerName: player?.user.name ?? null,
    members: row.members.map(({ user, lastReadAt }) => ({
      id: user.id,
      name: user.name,
      role: user.role,
      avatarPath: user.avatarUpdatedAt
        ? `/users/${user.id}/avatar?v=${user.avatarUpdatedAt.getTime()}`
        : null,
      lastReadAt: lastReadAt?.toISOString() ?? null,
    })),
    lastMessage: lastMessage
      ? {
          id: lastMessage.id,
          body: lastMessage.body,
          senderUserId: lastMessage.senderUserId,
          senderName: lastMessage.sender.name,
          createdAt: lastMessage.createdAt.toISOString(),
          attachmentKind: lastMessage.attachments?.[0]?.kind ?? null,
        }
      : null,
    gameRoom: row.gameRoom,
    tournament: row.tournament,
  };
}

export function createCommunityRouter({
  prisma,
  accessSecret,
  realtime,
  attachmentStorage,
  onlineProvider = { provider: 'SAFEPAY', environment: 'SANDBOX' },
}: CommunityRouterOptions): Router {
  const router = Router();
  const publish = (
    notifications: Array<CreatedNotification | null | undefined>,
  ) =>
    notifications.forEach(notification => {
      if (notification?.id && notification.createdAt)
        realtime.publishNotification(notificationEvent(notification));
    });
  const authenticate = requireAuth(prisma, accessSecret);
  const playerOnly = requireRole('PLAYER');
  const vendorOnly = requireRole('VENDOR');
  const messageUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_ATTACHMENT_BYTES,
      files: MAX_ATTACHMENTS_PER_MESSAGE,
      fields: 2,
      parts: MAX_ATTACHMENTS_PER_MESSAGE + 2,
    },
  }).array('files', MAX_ATTACHMENTS_PER_MESSAGE);
  /** Accepts JSON bodies as before, plus multipart bodies carrying up to four attachments. */
  const parseMessageUpload = (
    request: Request,
    response: Response,
    next: NextFunction,
  ) => {
    if (!request.is('multipart/form-data')) {
      next();
      return;
    }
    messageUpload(request, response, error => {
      if (error instanceof MulterError) {
        next(
          error.code === 'LIMIT_FILE_SIZE'
            ? new HttpError(
                413,
                'ATTACHMENT_TOO_LARGE',
                'Each attachment may be up to 5 MB.',
              )
            : error.code === 'LIMIT_FILE_COUNT' ||
              error.code === 'LIMIT_UNEXPECTED_FILE'
            ? new HttpError(
                400,
                'TOO_MANY_ATTACHMENTS',
                `Attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`,
              )
            : new HttpError(
                400,
                'INVALID_ATTACHMENT_UPLOAD',
                'The attachment upload is invalid.',
              ),
        );
        return;
      }
      next(error);
    });
  };

  /** Finds or opens the one-to-one venue chat between a player and the vendor that owns the venue. */
  async function openVenueConversation(
    tx: Prisma.TransactionClient,
    venue: { id: string; name: string; vendorUserId: string },
    playerUserId: string,
  ) {
    const existing = await tx.conversation.findFirst({
      where: {
        kind: 'VENUE_VENDOR',
        venueId: venue.id,
        AND: [
          { members: { some: { userId: playerUserId } } },
          { members: { some: { userId: venue.vendorUserId } } },
        ],
      },
      include: conversationInclude,
    });
    if (existing) return existing;
    return tx.conversation.create({
      data: {
        kind: 'VENUE_VENDOR',
        venueId: venue.id,
        title: `${venue.name} · venue chat`,
        members: {
          create: [{ userId: playerUserId }, { userId: venue.vendorUserId }],
        },
      },
      include: conversationInclude,
    });
  }

  router.post(
    '/vendors/me/bookings/:bookingId/conversation',
    authenticate,
    vendorOnly,
    async (request, response, next) => {
      try {
        const bookingId = routeId(request, 'bookingId');
        const conversation = await prisma.$transaction(async tx => {
          const booking = await tx.booking.findFirst({
            where: {
              id: bookingId,
              venue: { vendorProfile: { ownerUserId: request.auth!.userId } },
            },
            select: {
              id: true,
              source: true,
              customerUserId: true,
              customer: { select: { id: true, role: true, status: true } },
              venue: { select: { id: true, name: true } },
            },
          });
          if (!booking)
            throw new HttpError(
              404,
              'BOOKING_NOT_FOUND',
              'The booking was not found.',
            );
          if (!booking.customer || booking.customer.role !== 'PLAYER') {
            throw new HttpError(
              409,
              'CUSTOMER_HAS_NO_ACCOUNT',
              booking.source === 'WALK_IN'
                ? 'Walk-in customers do not have a PlaySpot account. Call them on the phone number saved with the booking.'
                : 'This booking has no player account to chat with.',
            );
          }
          if (booking.customer.status !== 'ACTIVE')
            throw new HttpError(
              409,
              'CUSTOMER_UNAVAILABLE',
              'This player account is not active.',
            );
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "venues" WHERE "id" = ${booking.venue.id}::uuid FOR UPDATE`,
          );
          return openVenueConversation(
            tx,
            {
              id: booking.venue.id,
              name: booking.venue.name,
              vendorUserId: request.auth!.userId,
            },
            booking.customer.id,
          );
        });
        response.status(200).json(apiSuccess(conversationDto(conversation)));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/venues/:venueId/conversations',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      try {
        const venueId = routeId(request, 'venueId');
        const conversation = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "venues" WHERE "id" = ${venueId}::uuid FOR UPDATE`,
          );
          const venue = await tx.venue.findFirst({
            where: { id: venueId, published: true, deletedAt: null },
            select: {
              id: true,
              name: true,
              vendorProfile: { select: { ownerUserId: true } },
            },
          });
          if (!venue)
            throw new HttpError(
              404,
              'VENUE_NOT_FOUND',
              'The venue was not found.',
            );
          return openVenueConversation(
            tx,
            {
              id: venue.id,
              name: venue.name,
              vendorUserId: venue.vendorProfile.ownerUserId,
            },
            request.auth!.userId,
          );
        });
        response.status(200).json(apiSuccess(conversationDto(conversation)));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/game-rooms',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      const parsed = roomCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const input = parsed.data;
        const inviteCode =
          input.visibility === 'PRIVATE'
            ? randomBytes(32).toString('base64url')
            : undefined;
        const roomId = randomUUID();
        const result = await prisma.$transaction(async tx => {
          const sport = await tx.sport.findFirst({
            where: { id: input.sportId, isActive: true },
            select: { id: true },
          });
          if (!sport)
            throw new HttpError(
              400,
              'INVALID_SPORT',
              'The selected sport is unavailable.',
            );

          let venue: {
            id: string;
            name: string;
            vendorProfile: { ownerUserId: string };
          } | null = null;
          if (input.venueId) {
            venue = await tx.venue.findFirst({
              where: { id: input.venueId, deletedAt: null, published: true },
              select: {
                id: true,
                name: true,
                vendorProfile: { select: { ownerUserId: true } },
              },
            });
            if (!venue)
              throw new HttpError(
                404,
                'VENUE_NOT_FOUND',
                'The venue was not found.',
              );
          }

          let totalCostPaisa = 0;
          let bookingId: string | null = null;
          if (input.courtId) {
            await tx.$queryRaw<Array<{ id: string }>>(
              Prisma.sql`SELECT "id" FROM "courts" WHERE "id" = ${input.courtId}::uuid FOR UPDATE`,
            );
            const court = await tx.court.findFirst({
              where: {
                id: input.courtId,
                venueId: input.venueId!,
                sportId: input.sportId,
                isActive: true,
              },
              select: {
                id: true,
                venueId: true,
                sportId: true,
                hourlyPricePaisa: true,
                slotDurationMinutes: true,
                openingTime: true,
                closingTime: true,
                availableDays: true,
                venue: { select: { id: true, timeZone: true } },
              },
            });
            if (!court)
              throw new HttpError(
                404,
                'COURT_NOT_FOUND',
                'The selected court is not active at the selected venue/sport.',
              );

            const localStart = utcInstantToLocal(
              input.startsAt,
              court.venue.timeZone,
            );
            const localEnd = utcInstantToLocal(
              input.endsAt,
              court.venue.timeZone,
            );
            const startMinute = localStart
              ? timeToMinutes(localStart.time)
              : undefined;
            const endMinute = localEnd
              ? timeToMinutes(localEnd.time)
              : undefined;
            const opening = timeToMinutes(court.openingTime);
            const closing = timeToMinutes(court.closingTime);
            const weekday = localStart
              ? weekdayForDate(localStart.date)
              : undefined;
            const dayIsOpen = Boolean(
              weekday &&
                court.availableDays.some(
                  day =>
                    day.slice(0, 3).toLowerCase() === weekday.toLowerCase(),
                ),
            );
            const duration =
              (input.endsAt.getTime() - input.startsAt.getTime()) / 60_000;
            if (
              !localStart ||
              !localEnd ||
              localStart.date !== localEnd.date ||
              startMinute === undefined ||
              endMinute === undefined ||
              opening === undefined ||
              closing === undefined ||
              !dayIsOpen ||
              startMinute < opening ||
              endMinute > closing ||
              endMinute <= startMinute ||
              (startMinute - opening) % court.slotDurationMinutes !== 0 ||
              duration % court.slotDurationMinutes !== 0
            ) {
              throw new HttpError(
                409,
                'ROOM_SLOT_CLOSED',
                'The selected room time does not fit the court operating schedule.',
              );
            }

            const [block, overlap] = await Promise.all([
              tx.courtBlock.findFirst({
                where: {
                  courtId: court.id,
                  startsAt: { lt: input.endsAt },
                  endsAt: { gt: input.startsAt },
                },
                select: { id: true },
              }),
              tx.booking.findFirst({
                where: {
                  courtId: court.id,
                  startsAt: { lt: input.endsAt },
                  endsAt: { gt: input.startsAt },
                  OR: [
                    { status: { in: ['CONFIRMED', 'COMPLETED'] } },
                    {
                      status: 'PENDING_PAYMENT',
                      holdExpiresAt: { gt: new Date() },
                    },
                  ],
                },
                select: { id: true },
              }),
            ]);
            if (block)
              throw new HttpError(
                409,
                'ROOM_SLOT_BLOCKED',
                'The selected room time is blocked by the venue.',
              );
            if (overlap)
              throw new HttpError(
                409,
                'ROOM_SLOT_UNAVAILABLE',
                'The selected court time is already reserved.',
              );

            totalCostPaisa = Math.round(
              (court.hourlyPricePaisa * duration) / 60,
            );
            if (!Number.isSafeInteger(totalCostPaisa))
              throw new HttpError(
                400,
                'INVALID_ROOM_PRICE',
                'The room court price is outside the supported range.',
              );
            const organizerShare = totalCostPaisa;
            const roomPaymentStatus = input.paymentMode === 'ONLINE' ? 'PENDING' as const
              : input.paymentMode === 'BANK_TRANSFER' ? 'PENDING' as const : 'DUE_AT_VENUE' as const;
            const booking = await tx.booking.create({
              data: {
                venueId: court.venueId,
                courtId: court.id,
                customerUserId: request.auth!.userId,
                createdByUserId: request.auth!.userId,
                source: 'APP',
                status: 'CONFIRMED',
                paymentMode: input.paymentMode,
                paymentStatus: totalCostPaisa ? roomPaymentStatus : 'PAID',
                startsAt: input.startsAt,
                endsAt: input.endsAt,
                timeZone: court.venue.timeZone,
                groundFeePaisa: totalCostPaisa,
                addOnsTotalPaisa: 0,
                totalPaisa: totalCostPaisa,
                currency: 'PKR',
                holdExpiresAt: null,
                participants: {
                  create: {
                    userId: request.auth!.userId,
                    isOrganizer: true,
                    sharePaisa: organizerShare,
                    paymentStatus: totalCostPaisa ? (input.paymentMode === 'PAY_AT_VENUE' ? 'UNPAID' : 'PENDING') : 'PAID',
                    contribution: {
                      create: {
                        amountDuePaisa: organizerShare,
                        amountPaidPaisa: 0,
                        status: totalCostPaisa ? (input.paymentMode === 'PAY_AT_VENUE' ? 'UNPAID' : 'PENDING') : 'PAID',
                      },
                    },
                  },
                },
              },
              select: {
                id: true,
                participants: {
                  select: { id: true, contribution: { select: { id: true } } },
                },
              },
            });
            bookingId = booking.id;

            if (totalCostPaisa) {
              const contributionId = booking.participants[0]?.contribution?.id;
              if (!contributionId)
                throw new HttpError(
                  500,
                  'ROOM_CONTRIBUTION_FAILED',
                  'The organizer payment share could not be created.',
                );
              const paymentStatus = input.paymentMode === 'ONLINE' ? 'PENDING' as const
                : input.paymentMode === 'BANK_TRANSFER' ? 'AWAITING_TRANSFER' as const : 'DUE_AT_VENUE' as const;
              const payment = await tx.payment.create({
                data: {
                  userId: request.auth!.userId,
                  provider: input.paymentMode === 'ONLINE' ? onlineProvider.provider : 'MANUAL',
                  method: input.paymentMode,
                  environment: input.paymentMode === 'ONLINE' ? onlineProvider.environment : 'MANUAL',
                  purpose: 'BOOKING_CONTRIBUTION',
                  status: paymentStatus,
                  amountPaisa: organizerShare,
                  currency: 'PKR',
                  contributionId,
                  idempotencyKey: `game-room:${roomId}:seat:0`,
                },
              });
              if (input.paymentMode !== 'ONLINE') await tx.paymentStatusAudit.create({ data: {
                  paymentId: payment.id,
                  actorUserId: request.auth!.userId,
                  previousStatus: null,
                  newStatus: paymentStatus,
                  amountPaisa: organizerShare,
                  reason: input.paymentMode === 'BANK_TRANSFER' ? 'GAME_ROOM_ORGANIZER_BANK_TRANSFER_SELECTED' : 'GAME_ROOM_ORGANIZER_SHARE_DUE_AT_VENUE',
                } });
            }
          }

          // At creation the organizer is the only joined player, so their share is the full price.
          const totalCostPaisaShares = sharesForMembers(
            totalCostPaisa,
            [{ userId: request.auth!.userId, seatIndex: 0 }],
            request.auth!.userId,
            input.paymentMode === 'PAY_AT_VENUE' ? 'DUE_AT_VENUE' : 'PENDING',
          );
          const createdRoom = await tx.gameRoom.create({
            data: {
              id: roomId,
              organizerUserId: request.auth!.userId,
              sportId: input.sportId,
              venueId: input.venueId ?? null,
              courtId: input.courtId ?? null,
              bookingId,
              title: input.title,
              locationLabel: input.locationLabel,
              startsAt: input.startsAt,
              endsAt: input.endsAt,
              visibility: input.visibility,
              inviteCodeHash: inviteCode
                ? hashInvite(inviteCode).toString('hex')
                : null,
              capacity: input.capacity,
              totalCostPaisa,
              perPlayerSharePaisa: totalCostPaisa,
              paymentMode: input.paymentMode,
              members: {
                create: {
                  userId: request.auth!.userId,
                  role: 'ORGANIZER',
                  seatIndex: 0,
                },
              },
              shares: {
                create: totalCostPaisaShares.map(share => ({ ...share })),
              },
              conversation: {
                create: {
                  kind: 'GAME_ROOM',
                  title: input.title,
                  members: {
                    create: [
                      ...new Set(
                        [
                          request.auth!.userId,
                          venue?.vendorProfile.ownerUserId,
                        ].filter((id): id is string => Boolean(id)),
                      ),
                    ].map(userId => ({ userId })),
                  },
                },
              },
            },
            include: roomInclude,
          });
          const roomNotification =
            venue && tx.notification?.create
              ? await tx.notification.create({
                  data: {
                    userId: venue.vendorProfile.ownerUserId,
                    type: 'BOOKING',
                    title: bookingId ? 'New game room booking' : 'New game room at your venue',
                    body: bookingId
                      ? `${createdRoom.title} reserved ${venue.name}. The organizer's payment method is ${input.paymentMode.replaceAll('_', ' ').toLowerCase()}.`
                      : `${createdRoom.title} was created at ${venue.name}.`,
                    payload: {
                      kind: bookingId ? 'GAME_ROOM_BOOKED' : 'GAME_ROOM_CREATED',
                      gameRoomId: createdRoom.id,
                      venueId: venue.id,
                      ...(bookingId ? { bookingId } : {}),
                    },
                  },
                })
              : null;
          return { room: createdRoom, notification: roomNotification };
        });
        if (result.notification?.id && result.notification.createdAt)
          realtime.publishNotification({
            userId: result.notification.userId,
            notification: {
              id: result.notification.id,
              userId: result.notification.userId,
              type: result.notification.type,
              title: result.notification.title,
              body: result.notification.body,
              payload: result.notification.payload,
              readAt: result.notification.readAt?.toISOString() ?? null,
              createdAt: result.notification.createdAt.toISOString(),
            },
          });
        response
          .status(201)
          .json(
            apiSuccess({
              room: roomDto(result.room),
              ...(inviteCode ? { inviteCode } : {}),
            }),
          );
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/game-rooms', async (request, response, next) => {
    const parsed = roomListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      invalid(response, parsed.error.issues);
      return;
    }
    try {
      const { page, limit, sportId, city, from, to } = parsed.data;
      const where: Prisma.GameRoomWhereInput = {
        visibility: 'PUBLIC',
        status: 'OPEN',
        ...(sportId ? { sportId } : {}),
        ...(city
          ? { locationLabel: { contains: city, mode: 'insensitive' } }
          : {}),
        ...(from || to
          ? {
              startsAt: {
                ...(from ? { gte: from } : {}),
                ...(to ? { lte: to } : {}),
              },
            }
          : {}),
      };
      const [rows, total] = await Promise.all([
        prisma.gameRoom.findMany({
          where,
          include: roomInclude,
          orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.gameRoom.count({ where }),
      ]);
      response
        .status(200)
        .json(apiSuccess(rows.map(roomDto), { page, limit, total }));
    } catch (error) {
      next(error);
    }
  });

  router.get(
    '/game-rooms/me',
    authenticate,
    async (request, response, next) => {
      try {
        const rooms = await prisma.gameRoom.findMany({
          where: {
            OR: [
              { organizerUserId: request.auth!.userId },
              { members: { some: { userId: request.auth!.userId } } },
              ...(request.auth!.role === 'VENDOR'
                ? [
                    {
                      venue: {
                        vendorProfile: { ownerUserId: request.auth!.userId },
                      },
                    },
                  ]
                : []),
            ],
          },
          include: roomInclude,
          orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
        });
        response.status(200).json(apiSuccess(rooms.map(roomDto)));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/game-rooms/:roomId/invite',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      try {
        const roomId = routeId(request, 'roomId');
        const inviteCode = randomBytes(32).toString('base64url');
        const changed = await prisma.gameRoom.updateMany({
          where: {
            id: roomId,
            organizerUserId: request.auth!.userId,
            visibility: 'PRIVATE',
            status: { in: ['OPEN', 'FULL'] },
          },
          data: { inviteCodeHash: hashInvite(inviteCode).toString('hex') },
        });
        if (!changed.count)
          throw new HttpError(
            404,
            'PRIVATE_ROOM_NOT_FOUND',
            'The private room was not found or is closed.',
          );
        response.status(200).json(apiSuccess({ inviteCode }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    '/game-rooms/:roomId',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      const parsed = roomUpdateSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const roomId = routeId(request, 'roomId');
        const input = parsed.data;
        const now = new Date();
        const result = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "game_rooms" WHERE "id" = ${roomId}::uuid FOR UPDATE`,
          );
          const room = await tx.gameRoom.findFirst({
            where: { id: roomId, organizerUserId: request.auth!.userId },
            include: {
              ...roomInclude,
              court: {
                select: {
                  id: true,
                  name: true,
                  hourlyPricePaisa: true,
                  slotDurationMinutes: true,
                  openingTime: true,
                  closingTime: true,
                  availableDays: true,
                  venue: { select: { timeZone: true } },
                },
              },
            },
          });
          if (!room)
            throw new HttpError(
              404,
              'ROOM_NOT_FOUND',
              'The room was not found.',
            );
          if (!['OPEN', 'FULL'].includes(room.status))
            throw new HttpError(
              409,
              'ROOM_CLOSED',
              'Closed or cancelled rooms cannot be edited.',
            );
          if (room.startsAt <= now)
            throw new HttpError(
              409,
              'ROOM_ALREADY_STARTED',
              'A room cannot be edited after its scheduled start.',
            );

          const data: Prisma.GameRoomUpdateInput = {};
          if (input.title !== undefined) data.title = input.title;
          if (input.locationLabel !== undefined)
            data.locationLabel = input.locationLabel;

          // Schedule: free-form for rooms without a court; court rooms move their reservation to another
          // slot of the same length, so the court price and every seat's share stay the same.
          const scheduleChanged =
            input.startsAt &&
            input.endsAt &&
            (input.startsAt.getTime() !== room.startsAt.getTime() ||
              input.endsAt.getTime() !== room.endsAt.getTime());
          if (scheduleChanged && input.startsAt && input.endsAt) {
            if (room.court && room.bookingId) {
              const oldDuration =
                room.endsAt.getTime() - room.startsAt.getTime();
              if (
                input.endsAt.getTime() - input.startsAt.getTime() !==
                oldDuration
              ) {
                throw new HttpError(
                  409,
                  'ROOM_DURATION_LOCKED',
                  'Court rooms keep the same length so every player’s share stays the same. Pick a new start time with the same duration.',
                );
              }
              await tx.$queryRaw<Array<{ id: string }>>(
                Prisma.sql`SELECT "id" FROM "courts" WHERE "id" = ${room.court.id}::uuid FOR UPDATE`,
              );
              assertRoomCourtSchedule(room.court, input.startsAt, input.endsAt);
              const [block, overlap] = await Promise.all([
                tx.courtBlock.findFirst({
                  where: {
                    courtId: room.court.id,
                    startsAt: { lt: input.endsAt },
                    endsAt: { gt: input.startsAt },
                  },
                  select: { id: true },
                }),
                tx.booking.findFirst({
                  where: {
                    id: { not: room.bookingId },
                    courtId: room.court.id,
                    startsAt: { lt: input.endsAt },
                    endsAt: { gt: input.startsAt },
                    OR: [
                      { status: { in: ['CONFIRMED', 'COMPLETED'] } },
                      { status: 'PENDING_PAYMENT', holdExpiresAt: { gt: now } },
                    ],
                  },
                  select: { id: true },
                }),
              ]);
              if (block)
                throw new HttpError(
                  409,
                  'ROOM_SLOT_BLOCKED',
                  'The new room time is blocked by the venue.',
                );
              if (overlap)
                throw new HttpError(
                  409,
                  'ROOM_SLOT_UNAVAILABLE',
                  'The new court time is already reserved.',
                );
              await tx.booking.update({
                where: { id: room.bookingId },
                data: { startsAt: input.startsAt, endsAt: input.endsAt },
              });
            }
            data.startsAt = input.startsAt;
            data.endsAt = input.endsAt;
          }

          // Capacity is a maximum. It never determines the per-player price; the current roster does.
          if (
            input.capacity !== undefined &&
            input.capacity !== room.capacity
          ) {
            if (input.capacity < room.members.length) {
              throw new HttpError(
                409,
                'ROOM_CAPACITY_TOO_SMALL',
                `This room already has ${room.members.length} players.`,
              );
            }
            if (
              room.members.some(member => member.seatIndex >= input.capacity!)
            ) {
              throw new HttpError(
                409,
                'ROOM_SEATS_IN_USE',
                'Players are sitting in seats above the new capacity. Remove them first or choose a larger size.',
              );
            }
            data.capacity = input.capacity;
            data.status =
              room.members.length >= input.capacity ? 'FULL' : 'OPEN';
          }

          let inviteCode: string | undefined;
          if (input.visibility && input.visibility !== room.visibility) {
            data.visibility = input.visibility;
            if (input.visibility === 'PRIVATE') {
              inviteCode = randomBytes(32).toString('base64url');
              data.inviteCodeHash = hashInvite(inviteCode).toString('hex');
            } else {
              data.inviteCodeHash = null;
            }
          }

          await tx.gameRoom.update({ where: { id: roomId }, data });
          if (input.title !== undefined)
            await tx.conversation.updateMany({
              where: { gameRoomId: roomId },
              data: { title: input.title },
            });

          const changes = [
            input.title !== undefined && input.title !== room.title
              ? 'name'
              : null,
            scheduleChanged ? 'time' : null,
            input.locationLabel !== undefined &&
            input.locationLabel !== room.locationLabel
              ? 'location'
              : null,
            input.capacity !== undefined && input.capacity !== room.capacity
              ? 'size'
              : null,
          ].filter((item): item is string => Boolean(item));
          const notifications = changes.length
            ? await Promise.all(
                room.members
                  .filter(member => member.userId !== request.auth!.userId)
                  .map(member =>
                    tx.notification.create({
                      data: {
                        userId: member.userId,
                        type: 'SYSTEM',
                        title: `${input.title ?? room.title} was updated`,
                        body: `The host changed the room ${changes.join(
                          ', ',
                        )}.`,
                        payload: {
                          kind: 'GAME_ROOM_UPDATED',
                          gameRoomId: roomId,
                        },
                      },
                    }),
                  ),
              )
            : [];
          const fresh = await tx.gameRoom.findUniqueOrThrow({
            where: { id: roomId },
            include: roomInclude,
          });
          return { room: fresh, inviteCode, notifications };
        });
        publish(result.notifications);
        response
          .status(200)
          .json(
            apiSuccess({
              room: roomDto(result.room),
              ...(result.inviteCode ? { inviteCode: result.inviteCode } : {}),
            }),
          );
      } catch (error) {
        next(mapScheduleConflict(error));
      }
    },
  );
  router.post('/game-rooms/resolve-invite', authenticate, playerOnly, async (request, response, next) => {
    const parsed = roomInviteLookupSchema.safeParse(request.body ?? {});
    if (!parsed.success) { invalid(response, parsed.error.issues); return; }
    try {
      const room = await prisma.gameRoom.findFirst({
        where: {
          visibility: 'PRIVATE',
          inviteCodeHash: hashInvite(parsed.data.inviteCode).toString('hex'),
          status: 'OPEN',
          startsAt: { gt: new Date() },
        },
        include: roomInclude,
      });
      if (!room || room.members.length >= room.capacity) {
        throw new HttpError(404, 'PRIVATE_ROOM_NOT_FOUND', 'No open private room was found for that invite code.');
      }
      response.status(200).json(apiSuccess({ room: {
        id: room.id, title: room.title, locationLabel: room.locationLabel,
        startsAt: room.startsAt.toISOString(), endsAt: room.endsAt.toISOString(),
        timeZone: room.timeZone, visibility: room.visibility, capacity: room.capacity,
        memberCount: room.members.length, perPlayerSharePaisa: room.perPlayerSharePaisa,
        status: room.status, sport: room.sport,
      } }));
    } catch (error) { next(error); }
  });

  router.get(
    '/game-rooms/:roomId',
    authenticate,
    async (request, response, next) => {
      try {
        const roomId = routeId(request, 'roomId');
        const room = await prisma.gameRoom.findUnique({
          where: { id: roomId },
          include: roomInclude,
        });
        if (
          !room ||
          (room.visibility === 'PRIVATE' &&
            !room.members.some(
              member => member.userId === request.auth!.userId,
            ))
        ) {
          throw new HttpError(404, 'ROOM_NOT_FOUND', 'The room was not found.');
        }
        response.status(200).json(apiSuccess(roomDto(room)));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/game-rooms/:roomId/join',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      const parsed = roomJoinSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const roomId = routeId(request, 'roomId');
        const result = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "game_rooms" WHERE "id" = ${roomId}::uuid FOR UPDATE`,
          );
          const room = await tx.gameRoom.findUnique({
            where: { id: roomId },
            include: {
              members: { select: { userId: true, seatIndex: true } },
              venue: { select: { id: true, name: true, vendorProfile: { select: { ownerUserId: true } } } },
            },
          });
          if (!room || room.status !== 'OPEN' || room.startsAt <= new Date())
            throw new HttpError(
              404,
              'ROOM_NOT_FOUND',
              'The room is not open for joining.',
            );
          if (
            room.visibility === 'PRIVATE' &&
            (!parsed.data.inviteCode ||
              !inviteMatches(parsed.data.inviteCode, room.inviteCodeHash))
          ) {
            throw new HttpError(
              403,
              'INVALID_INVITE',
              'A valid invite code is required to join this private room.',
            );
          }
          if (
            room.members.some(member => member.userId === request.auth!.userId)
          )
            throw new HttpError(
              409,
              'ALREADY_JOINED',
              'You are already a member of this room.',
            );
          if (room.members.length >= room.capacity)
            throw new HttpError(
              409,
              'ROOM_FULL',
              'This room has reached its capacity.',
            );
          const occupied = new Set(
            room.members.map(member => member.seatIndex),
          );
          let seatIndex = 0;
          while (occupied.has(seatIndex)) seatIndex += 1;
          if (room.bookingId) {
            const booking = await tx.booking.findUnique({
              where: { id: room.bookingId },
              select: { id: true, status: true, startsAt: true },
            });
            if (
              !booking ||
              booking.status !== 'CONFIRMED' ||
              booking.startsAt <= new Date()
            ) {
              throw new HttpError(
                409,
                'ROOM_BOOKING_UNAVAILABLE',
                'The venue reservation is no longer active.',
              );
            }
            const priorParticipant = await tx.bookingParticipant.findUnique({
              where: {
                bookingId_userId: {
                  bookingId: booking.id,
                  userId: request.auth!.userId,
                },
              },
              include: { contribution: true },
            });
            if (priorParticipant?.contribution && priorParticipant.contribution.amountPaidPaisa > 0) {
              throw new HttpError(409, 'ROOM_SHARE_ALREADY_PAID', 'This player already paid a share for this venue booking.');
            }
            if (priorParticipant) {
              await tx.bookingParticipant.update({
                where: { id: priorParticipant.id },
                data: {
                  sharePaisa: 0,
                  paymentStatus: 'UNPAID',
                  contribution: {
                    upsert: {
                      create: { amountDuePaisa: 0, amountPaidPaisa: 0, status: 'UNPAID' },
                      update: { amountDuePaisa: 0, amountPaidPaisa: 0, status: 'UNPAID' },
                    },
                  },
                },
              });
            } else {
              await tx.bookingParticipant.create({
                data: {
                  bookingId: booking.id,
                  userId: request.auth!.userId,
                  sharePaisa: 0,
                  paymentStatus: 'UNPAID',
                  contribution: {
                    create: { amountDuePaisa: 0, amountPaidPaisa: 0, status: 'UNPAID' },
                    },
                  },
              });
            }
          }
          await tx.gameRoomMember.create({
            data: {
              gameRoomId: roomId,
              userId: request.auth!.userId,
              role: 'PLAYER',
              seatIndex,
            },
          });
          const conversation = await tx.conversation.findUnique({
            where: { gameRoomId: roomId },
            select: { id: true },
          });
          if (conversation)
            await tx.conversationMember.create({
              data: {
                conversationId: conversation.id,
                userId: request.auth!.userId,
              },
            });
          const count = room.members.length + 1;
          await tx.gameRoom.update({
            where: { id: roomId },
            data: {
              status: count >= room.capacity ? 'FULL' : 'OPEN',
              perPlayerSharePaisa: count ? Math.floor(room.totalCostPaisa / count) : 0,
            },
          });
          if (room.bookingId && room.totalCostPaisa > 0) {
            await redistributeRoomShares(tx, {
              roomId, bookingId: room.bookingId, totalCostPaisa: room.totalCostPaisa,
              organizerUserId: room.organizerUserId,
              members: [...room.members, { userId: request.auth!.userId, seatIndex }],
            });
          }
          const joinedPlayer = await tx.user.findUnique({ where: { id: request.auth!.userId }, select: { name: true } });
          const notification = room.venue && room.venue.vendorProfile.ownerUserId !== request.auth!.userId && tx.notification?.create
            ? await tx.notification.create({ data: {
                userId: room.venue.vendorProfile.ownerUserId,
                type: 'BOOKING',
                title: 'Player joined a game room',
                body: `${joinedPlayer?.name || 'A player'} joined ${room.title} at ${room.venue.name}. The room now has ${count} joined player${count === 1 ? '' : 's'}.`,
                payload: {
                  kind: 'GAME_ROOM_PLAYER_JOINED', gameRoomId: roomId, venueId: room.venue.id,
                  ...(room.bookingId ? { bookingId: room.bookingId } : {}),
                  playerUserId: request.auth!.userId,
                },
              } })
            : null;
          return {
            joined: true,
            memberCount: count,
            status: count >= room.capacity ? 'FULL' : 'OPEN',
            notification,
          };
        }, { maxWait: 10_000, timeout: 15_000 });
        try {
          publish([result.notification]);
        } catch (publishError) {
          console.error(`[community:game-room-join] Realtime notification failed: ${publishError instanceof Error ? publishError.message : 'Unknown error'}`);
        }
        const { notification: _notification, ...body } = result;
        response.status(200).json(apiSuccess(body));
      } catch (error) {
        if (!(error instanceof HttpError)) {
          console.error(`[community:game-room-join] ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
        next(error);
      }
    },
  );

  router.delete(
    '/game-rooms/:roomId/members/me',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      try {
        const roomId = routeId(request, 'roomId');
        const result = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "game_rooms" WHERE "id" = ${roomId}::uuid FOR UPDATE`,
          );
          const room = await tx.gameRoom.findUnique({
            where: { id: roomId },
            select: {
              id: true,
              status: true,
              organizerUserId: true,
              bookingId: true,
              totalCostPaisa: true,
              members: { select: { userId: true, seatIndex: true } },
            },
          });
          if (!room)
            throw new HttpError(
              404,
              'ROOM_NOT_FOUND',
              'The room was not found.',
            );
          if (room.organizerUserId === request.auth!.userId)
            throw new HttpError(
              409,
              'HOST_CANNOT_LEAVE',
              'The host must close the room instead of leaving it.',
            );
          await releaseRoomSeat(tx, {
            roomId,
            bookingId: room.bookingId,
            userId: request.auth!.userId,
            actorUserId: request.auth!.userId,
          });
          await tx.gameRoomMember.deleteMany({
            where: { gameRoomId: roomId, userId: request.auth!.userId },
          });
          const conversation = await tx.conversation.findUnique({
            where: { gameRoomId: roomId },
            select: { id: true },
          });
          if (conversation)
            await tx.conversationMember.deleteMany({
              where: {
                conversationId: conversation.id,
                userId: request.auth!.userId,
              },
            });
          const members = room.members.filter(member => member.userId !== request.auth!.userId);
          const remaining = members.length;
          const status = room.status === 'FULL' ? 'OPEN' : room.status;
          await tx.gameRoom.update({ where: { id: roomId }, data: {
            status, perPlayerSharePaisa: remaining ? Math.floor(room.totalCostPaisa / remaining) : 0,
          } });
          if (room.bookingId && room.totalCostPaisa > 0) await redistributeRoomShares(tx, {
            roomId, bookingId: room.bookingId, totalCostPaisa: room.totalCostPaisa,
            organizerUserId: room.organizerUserId, members,
          });
          return { left: true, memberCount: remaining, status };
        });
        response.status(200).json(apiSuccess(result));
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    '/game-rooms/:roomId/members/:userId',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      try {
        const roomId = routeId(request, 'roomId');
        const targetUserId = routeId(request, 'userId');
        const result = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "game_rooms" WHERE "id" = ${roomId}::uuid FOR UPDATE`,
          );
          const room = await tx.gameRoom.findUnique({
            where: { id: roomId },
            select: {
              id: true,
              organizerUserId: true,
              status: true,
              capacity: true,
              bookingId: true,
              totalCostPaisa: true,
              members: { select: { userId: true, seatIndex: true } },
            },
          });
          if (!room || room.organizerUserId !== request.auth!.userId)
            throw new HttpError(
              404,
              'ROOM_NOT_FOUND',
              'The room was not found.',
            );
          if (targetUserId === room.organizerUserId)
            throw new HttpError(
              409,
              'HOST_CANNOT_BE_REMOVED',
              'The room host cannot be removed.',
            );
          await releaseRoomSeat(tx, {
            roomId,
            bookingId: room.bookingId,
            userId: targetUserId,
            actorUserId: request.auth!.userId,
          });
          const removed = await tx.gameRoomMember.deleteMany({
            where: { gameRoomId: roomId, userId: targetUserId },
          });
          if (!removed.count)
            throw new HttpError(
              404,
              'ROOM_MEMBER_NOT_FOUND',
              'The room member was not found.',
            );
          const conversation = await tx.conversation.findUnique({
            where: { gameRoomId: roomId },
            select: { id: true },
          });
          if (conversation)
            await tx.conversationMember.deleteMany({
              where: { conversationId: conversation.id, userId: targetUserId },
            });
          const memberCount = room.members.length - 1;
          const status =
            room.status === 'FULL' && memberCount < room.capacity
              ? 'OPEN'
              : room.status;
          const members = room.members.filter(member => member.userId !== targetUserId);
          await tx.gameRoom.update({ where: { id: roomId }, data: {
            status, perPlayerSharePaisa: memberCount ? Math.floor(room.totalCostPaisa / memberCount) : 0,
          } });
          if (room.bookingId && room.totalCostPaisa > 0) await redistributeRoomShares(tx, {
            roomId, bookingId: room.bookingId, totalCostPaisa: room.totalCostPaisa,
            organizerUserId: room.organizerUserId, members,
          });
          return { removed: true, memberCount, status };
        });
        response.status(200).json(apiSuccess(result));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/game-rooms/:roomId/close',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      try {
        const roomId = routeId(request, 'roomId');
        const result = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "game_rooms" WHERE "id" = ${roomId}::uuid FOR UPDATE`,
          );
          const room = await tx.gameRoom.findFirst({
            where: {
              id: roomId,
              organizerUserId: request.auth!.userId,
              status: { in: ['OPEN', 'FULL'] },
            },
            select: { id: true, bookingId: true, startsAt: true },
          });
          if (!room)
            throw new HttpError(
              404,
              'ROOM_NOT_FOUND',
              'The room was not found or is already closed.',
            );
          const now = new Date();
          if (room.startsAt <= now)
            throw new HttpError(
              409,
              'ROOM_ALREADY_STARTED',
              'A room cannot be closed after its scheduled start.',
            );
          await tx.gameRoom.update({
            where: { id: roomId },
            data: { status: 'CLOSED' },
          });
          const refundNotifications = room.bookingId
            ? await cancelRoomBooking(tx, {
                bookingId: room.bookingId,
                actorUserId: request.auth!.userId,
                now,
              })
            : [];
          return {
            closed: true,
            bookingReleased: Boolean(room.bookingId),
            refundNotifications,
          };
        });
        const { refundNotifications, ...body } = result;
        publish(refundNotifications);
        response.status(200).json(apiSuccess(body));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/conversations',
    authenticate,
    async (request, response, next) => {
      try {
        const rows = await prisma.conversation.findMany({
          where: { members: { some: { userId: request.auth!.userId } } },
          include: conversationInclude,
          orderBy: { updatedAt: 'desc' },
        });
        const unreadRows = rows.length
          ? await prisma.$queryRaw<
              Array<{ conversation_id: string; unread_count: number }>
            >`
        SELECT cm.conversation_id::text AS conversation_id, COUNT(message.id)::int AS unread_count
        FROM public.conversation_members cm
        JOIN public.messages message ON message.conversation_id = cm.conversation_id
        WHERE cm.user_id = ${request.auth!.userId}::uuid
          AND message.sender_user_id <> cm.user_id
          AND message.created_at > GREATEST(COALESCE(cm.last_read_at, cm.joined_at), cm.joined_at)
        GROUP BY cm.conversation_id
      `
          : [];
        const unreadByConversation = new Map(
          unreadRows.map(item => [
            item.conversation_id,
            Number(item.unread_count),
          ]),
        );
        response
          .status(200)
          .json(
            apiSuccess(
              rows.map(row =>
                conversationDto(row, unreadByConversation.get(row.id) ?? 0),
              ),
            ),
          );
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/conversations/:conversationId/messages',
    authenticate,
    async (request, response, next) => {
      const parsed = messageListQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const conversationId = routeId(request, 'conversationId');
        const member = await prisma.conversationMember.findUnique({
          where: {
            conversationId_userId: {
              conversationId,
              userId: request.auth!.userId,
            },
          },
        });
        if (!member)
          throw new HttpError(
            404,
            'CONVERSATION_NOT_FOUND',
            'The conversation was not found.',
          );
        // `before` pages backwards through history; one extra row tells the client whether older messages exist.
        const rows = await prisma.message.findMany({
          where: {
            conversationId,
            ...(parsed.data.before
              ? { createdAt: { lt: parsed.data.before } }
              : {}),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: parsed.data.limit + 1,
          include: {
            sender: { select: { id: true, name: true } },
            attachments: {
              select: messageAttachmentSelect,
              orderBy: { createdAt: 'asc' },
            },
          },
        });
        const hasMore = rows.length > parsed.data.limit;
        const messages = rows.slice(0, parsed.data.limit);
        // Opening the latest page marks the chat read; paging back through history does not change read state.
        const readState = parsed.data.before
          ? null
          : await markConversationRead(
              prisma,
              realtime,
              conversationId,
              request.auth!.userId,
            );
        const members = await prisma.conversationMember.findMany({
          where: { conversationId },
          select: { userId: true, lastReadAt: true },
        });
        const data = messages.reverse().map(messageDto);
        response.status(200).json(
          apiSuccess(data, {
            page: 1,
            limit: parsed.data.limit,
            total: data.length,
            hasMore,
            readers: members.map(item => ({
              userId: item.userId,
              lastReadAt:
                item.userId === request.auth!.userId && readState
                  ? readState.lastReadAt
                  : item.lastReadAt?.toISOString() ?? null,
            })),
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/conversations/:conversationId/read',
    authenticate,
    async (request, response, next) => {
      try {
        const conversationId = routeId(request, 'conversationId');
        response
          .status(200)
          .json(
            apiSuccess(
              await markConversationRead(
                prisma,
                realtime,
                conversationId,
                request.auth!.userId,
              ),
            ),
          );
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/conversations/:conversationId/messages',
    authenticate,
    parseMessageUpload,
    async (request, response, next) => {
      const parsed = messageCreateSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const conversationId = routeId(request, 'conversationId');
        const files = Array.isArray(request.files) ? request.files : [];
        const attachments = files.map(validateAttachment);
        const uploadedPaths: string[] = [];
        try {
          if (attachmentStorage && attachments.length) {
            const membership = await prisma.conversation.findFirst({
              where: { id: conversationId, members: { some: { userId: request.auth!.userId } } },
              select: { id: true },
            });
            if (!membership) throw new HttpError(404, 'CONVERSATION_NOT_FOUND', 'The conversation was not found.');
            for (const attachment of attachments) {
              const storagePath = conversationId + '/' + randomUUID();
              await attachmentStorage.upload(storagePath, attachment.data, attachment.mimeType);
              attachment.storagePath = storagePath;
              uploadedPaths.push(storagePath);
            }
          }
          const message = await sendMessage(
            prisma,
            realtime,
            conversationId,
            request.auth!.userId,
            parsed.data.body,
            attachments,
          );
          response.status(201).json(apiSuccess(message));
        } catch (error) {
          if (attachmentStorage) {
            await Promise.all(uploadedPaths.map(path => attachmentStorage.delete(path).catch(() => undefined)));
          }
          throw error;
        }
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/conversations/:conversationId/attachments/:attachmentId',
    authenticate,
    async (request, response, next) => {
      try {
        const conversationId = routeId(request, 'conversationId');
        const attachmentId = routeId(request, 'attachmentId');
        const attachment = await prisma.messageAttachment.findFirst({
          where: {
            id: attachmentId,
            message: {
              conversationId,
              conversation: {
                members: { some: { userId: request.auth!.userId } },
              },
            },
          },
          select: {
            kind: true,
            mimeType: true,
            fileName: true,
            sizeBytes: true,
            data: true,
            storagePath: true,
          },
        });
        if (!attachment)
          throw new HttpError(
            404,
            'ATTACHMENT_NOT_FOUND',
            'The attachment was not found.',
          );
        const inline =
          attachment.kind === 'IMAGE' ||
          attachment.mimeType === 'application/pdf';
        const asciiName = attachment.fileName
          .replace(/[^\x20-\x7e]/g, '_')
          .replace(/[\\"]/g, '_');
        response.set({
          'Content-Type': attachment.mimeType,
          'Content-Length': String(attachment.sizeBytes),
          'Content-Disposition': `${
            inline ? 'inline' : 'attachment'
          }; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(
            attachment.fileName,
          )}`,
          'Cache-Control': 'private, max-age=86400, immutable',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy':
            "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
          'Cross-Origin-Resource-Policy': 'same-site',
        });
        const contents = attachment.storagePath
          ? attachmentStorage ? await attachmentStorage.read(attachment.storagePath) : null
          : attachment.data ? Buffer.from(attachment.data) : null;
        if (!contents) throw new HttpError(503, 'ATTACHMENT_STORAGE_UNAVAILABLE', 'Chat file storage is unavailable.');
        response.status(200).end(contents);
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/tournaments', async (request, response, next) => {
    const parsed = tournamentListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      invalid(response, parsed.error.issues);
      return;
    }
    try {
      const { page, limit, sportId, status } = parsed.data;
      await syncTournamentStatuses(prisma);
      const where: Prisma.TournamentWhereInput = {
        ...(sportId ? { sportId } : {}),
        ...(status ? { status } : {}),
      };
      const [items, total] = await Promise.all([
        prisma.tournament.findMany({
          where,
          include: {
            venue: { select: { id: true, name: true, city: true } },
            sport: { select: { id: true, name: true, code: true } },
            organizer: { select: { id: true, name: true } },
            _count: {
              select: { participants: { where: { status: 'REGISTERED' } } },
            },
          },
          orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.tournament.count({ where }),
      ]);
      response.status(200).json(
        apiSuccess(
          items.map(item => ({
            ...item,
            startsAt: item.startsAt.toISOString(),
            endsAt: item.endsAt.toISOString(),
            createdAt: item.createdAt.toISOString(),
            updatedAt: item.updatedAt.toISOString(),
            registeredTeams: item._count.participants,
          })),
          { page, limit, total },
        ),
      );
    } catch (error) {
      next(error);
    }
  });

  router.get(
    '/tournaments/me',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      try {
        await syncTournamentStatuses(prisma);
        const rows = await prisma.tournament.findMany({
          where: {
            participants: {
              some: { userId: request.auth!.userId, status: 'REGISTERED' },
            },
          },
          include: {
            venue: { select: { id: true, name: true, city: true } },
            sport: { select: { id: true, name: true, code: true } },
            organizer: { select: { id: true, name: true } },
            reservations: {
              where: { status: { not: 'CANCELLED' } },
              include: { court: { select: { id: true, name: true } } },
              orderBy: { startsAt: 'asc' },
            },
            participants: {
              where: { status: 'REGISTERED' },
              include: { user: { select: { id: true, name: true } } },
              orderBy: [
                { points: 'desc' },
                { wins: 'desc' },
                { joinedAt: 'asc' },
              ],
            },
            _count: {
              select: { participants: { where: { status: 'REGISTERED' } } },
            },
          },
          orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
        });
        response.status(200).json(
          apiSuccess(
            rows.map(row => ({
              ...row,
              startsAt: row.startsAt.toISOString(),
              endsAt: row.endsAt.toISOString(),
              createdAt: row.createdAt.toISOString(),
              updatedAt: row.updatedAt.toISOString(),
              registeredTeams: row._count.participants,
            })),
          ),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/tournaments',
    authenticate,
    vendorOnly,
    async (request, response, next) => {
      const parsed = tournamentCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const input = parsed.data;
        const { courtIds, ...tournamentInput } = input;
        const tournament = await prisma.$transaction(async tx => {
          const venue = await tx.venue.findFirst({
            where: {
              id: input.venueId,
              deletedAt: null,
              vendorProfile: { ownerUserId: request.auth!.userId },
            },
            select: { id: true, timeZone: true },
          });
          if (!venue)
            throw new HttpError(
              404,
              'VENUE_NOT_FOUND',
              'The venue was not found.',
            );
          const sport = await tx.sport.findFirst({
            where: { id: input.sportId, isActive: true },
            select: { id: true },
          });
          if (!sport)
            throw new HttpError(
              400,
              'INVALID_SPORT',
              'The selected sport is unavailable.',
            );

          const orderedCourtIds = [...courtIds].sort();
          for (const courtId of orderedCourtIds) {
            await tx.$queryRaw<Array<{ id: string }>>(
              Prisma.sql`SELECT "id" FROM "courts" WHERE "id" = ${courtId}::uuid FOR UPDATE`,
            );
          }
          const courts = await tx.court.findMany({
            where: {
              id: { in: orderedCourtIds },
              venueId: venue.id,
              sportId: sport.id,
              isActive: true,
            },
            select: {
              id: true,
              name: true,
              venueId: true,
              sportId: true,
              hourlyPricePaisa: true,
              slotDurationMinutes: true,
              openingTime: true,
              closingTime: true,
              availableDays: true,
              venue: { select: { id: true, timeZone: true } },
            },
          });
          if (courts.length !== orderedCourtIds.length)
            throw new HttpError(
              400,
              'INVALID_TOURNAMENT_COURT',
              'Choose active courts for this sport at the selected venue.',
            );

          for (const court of courts) {
            const amountPaisa = assertTournamentCourtSchedule(
              court,
              input.startsAt,
              input.endsAt,
            );
            if (
              !Number.isSafeInteger(amountPaisa) ||
              amountPaisa > 2_000_000_000
            ) {
              throw new HttpError(
                400,
                'TOURNAMENT_COURT_PRICE_INVALID',
                'The tournament court price is outside the supported range.',
              );
            }
            const [block, overlap] = await Promise.all([
              tx.courtBlock.findFirst({
                where: {
                  courtId: court.id,
                  startsAt: { lt: input.endsAt },
                  endsAt: { gt: input.startsAt },
                },
                select: { id: true },
              }),
              tx.booking.findFirst({
                where: {
                  courtId: court.id,
                  startsAt: { lt: input.endsAt },
                  endsAt: { gt: input.startsAt },
                  OR: [
                    { status: { in: ['CONFIRMED', 'COMPLETED'] } },
                    {
                      status: 'PENDING_PAYMENT',
                      holdExpiresAt: { gt: new Date() },
                    },
                  ],
                },
                select: { id: true },
              }),
            ]);
            if (block)
              throw new HttpError(
                409,
                'TOURNAMENT_COURT_BLOCKED',
                'A selected court is blocked during the tournament time.',
              );
            if (overlap)
              throw new HttpError(
                409,
                'TOURNAMENT_COURT_UNAVAILABLE',
                'A selected court already has a booking during the tournament time.',
              );
          }

          const created = await tx.tournament.create({
            data: {
              ...tournamentInput,
              organizerUserId: request.auth!.userId,
              timeZone: venue.timeZone,
              conversation: {
                create: {
                  kind: 'TOURNAMENT',
                  title: input.title,
                  members: { create: { userId: request.auth!.userId } },
                },
              },
            },
            include: {
              venue: { select: { id: true, name: true, city: true } },
              sport: { select: { id: true, name: true, code: true } },
              organizer: { select: { id: true, name: true } },
            },
          });

          for (const court of courts) {
            await tx.booking.create({
              data: {
                venueId: court.venueId,
                courtId: court.id,
                customerUserId: request.auth!.userId,
                createdByUserId: request.auth!.userId,
                tournamentId: created.id,
                source: 'TOURNAMENT',
                status: 'CONFIRMED',
                paymentMode: 'PAY_AT_VENUE',
                paymentStatus: 'PAID',
                startsAt: input.startsAt,
                endsAt: input.endsAt,
                timeZone: court.venue.timeZone,
                groundFeePaisa: 0,
                addOnsTotalPaisa: 0,
                totalPaisa: 0,
                currency: 'PKR',
                holdExpiresAt: null,
              },
            });
          }
          return tx.tournament.findUniqueOrThrow({
            where: { id: created.id },
            include: {
              venue: { select: { id: true, name: true, city: true } },
              sport: { select: { id: true, name: true, code: true } },
              organizer: { select: { id: true, name: true } },
              reservations: {
                include: { court: { select: { id: true, name: true } } },
                orderBy: { startsAt: 'asc' },
              },
            },
          });
        });
        response
          .status(201)
          .json(
            apiSuccess({
              ...tournament,
              startsAt: tournament.startsAt.toISOString(),
              endsAt: tournament.endsAt.toISOString(),
            }),
          );
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/tournaments/:tournamentId', async (request, response, next) => {
    try {
      const tournamentId = routeId(request, 'tournamentId');
      await syncTournamentStatuses(prisma);
      const tournament = await prisma.tournament.findUnique({
        where: { id: tournamentId },
        include: {
          venue: { select: { id: true, name: true, city: true } },
          sport: { select: { id: true, name: true, code: true } },
          organizer: { select: { id: true, name: true } },
          reservations: {
            where: { status: { not: 'CANCELLED' } },
            include: { court: { select: { id: true, name: true } } },
            orderBy: { startsAt: 'asc' },
          },
          participants: {
            where: { status: 'REGISTERED' },
            include: { user: { select: { id: true, name: true } } },
            orderBy: [
              { points: 'desc' },
              { wins: 'desc' },
              { joinedAt: 'asc' },
            ],
          },
        },
      });
      if (!tournament)
        throw new HttpError(
          404,
          'TOURNAMENT_NOT_FOUND',
          'The tournament was not found.',
        );
      response
        .status(200)
        .json(
          apiSuccess({
            ...tournament,
            startsAt: tournament.startsAt.toISOString(),
            endsAt: tournament.endsAt.toISOString(),
            createdAt: tournament.createdAt.toISOString(),
            updatedAt: tournament.updatedAt.toISOString(),
          }),
        );
    } catch (error) {
      next(error);
    }
  });

  router.get(
    '/tournaments/:tournamentId/teams/me',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      try {
        const tournamentId = routeId(request, 'tournamentId');
        const participant = await prisma.tournamentParticipant.findUnique({
          where: {
            tournamentId_userId: { tournamentId, userId: request.auth!.userId },
          },
        });
        if (!participant)
          throw new HttpError(
            404,
            'TEAM_NOT_FOUND',
            'Your tournament team was not found.',
          );
        const payment = await prisma.payment.findFirst({
          where: {
            tournamentParticipantId: participant.id,
            status: {
              in: [
                'PENDING',
                'PROCESSING',
                'DUE_AT_VENUE',
                'AWAITING_TRANSFER',
                'PROOF_SUBMITTED',
              ],
            },
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            method: true,
            status: true,
            amountPaisa: true,
            currency: true,
            receipts: {
              orderBy: { submittedAt: 'desc' },
              take: 1,
              select: { id: true, fileName: true, status: true, submittedAt: true },
            },
          },
        });
        response.status(200).json(
          apiSuccess({
            participant: {
              id: participant.id,
              teamName: participant.teamName,
              teamMemberNames: participant.teamMemberNames,
              paymentStatus: participant.paymentStatus,
              totalEntryFeePaisa: participant.totalEntryFeePaisa,
            },
            activePayment: payment,
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/tournaments/:tournamentId/teams',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      const parsed = tournamentJoinSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const tournamentId = routeId(request, 'tournamentId');
        const participant = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "tournaments" WHERE "id" = ${tournamentId}::uuid FOR UPDATE`,
          );
          const tournament = await tx.tournament.findUnique({
            where: { id: tournamentId },
            select: {
              id: true,
              organizerUserId: true,
              title: true,
              maxTeams: true,
              teamSize: true,
              startsAt: true,
              status: true,
              registrationOpen: true,
              entryFeePerPlayerPaisa: true,
              participants: {
                where: { status: 'REGISTERED' },
                select: { id: true },
              },
            },
          });
          if (!tournament)
            throw new HttpError(
              404,
              'TOURNAMENT_NOT_FOUND',
              'The tournament was not found.',
            );
          if (
            !tournament.registrationOpen ||
            tournament.status !== 'UPCOMING' ||
            tournament.startsAt <= new Date()
          )
            throw new HttpError(
              409,
              'REGISTRATION_CLOSED',
              'Tournament registration is closed.',
            );
          if (tournament.participants.length >= tournament.maxTeams)
            throw new HttpError(
              409,
              'TOURNAMENT_FULL',
              'The tournament has reached its team limit.',
            );
          const teamMemberNames = parsed.data.teamMemberNames;
          if (teamMemberNames.length !== tournament.teamSize - 1) {
            throw new HttpError(
              400,
              'TOURNAMENT_TEAM_SIZE_MISMATCH',
              `Enter exactly ${tournament.teamSize - 1} teammate name(s).`,
            );
          }
          if (
            new Set(teamMemberNames.map(name => name.toLocaleLowerCase()))
              .size !== teamMemberNames.length
          ) {
            throw new HttpError(
              400,
              'DUPLICATE_TEAM_MEMBER',
              'Each teammate name must be unique.',
            );
          }
          const existing = await tx.tournamentParticipant.findUnique({
            where: {
              tournamentId_userId: {
                tournamentId,
                userId: request.auth!.userId,
              },
            },
          });
          if (existing && existing.status !== 'WITHDRAWN')
            throw new HttpError(
              409,
              'ALREADY_REGISTERED',
              'You already have a team registered.',
            );
          const totalEntryFeePaisa =
            tournament.entryFeePerPlayerPaisa * tournament.teamSize;
          if (
            !Number.isSafeInteger(totalEntryFeePaisa) ||
            totalEntryFeePaisa > 2_000_000_000
          ) {
            throw new HttpError(
              400,
              'TOURNAMENT_ENTRY_FEE_TOO_HIGH',
              'The total entry fee for one team is outside the supported range.',
            );
          }
          const data = {
            teamName: parsed.data.teamName,
            teamMemberNames,
            entryFeePerPlayerPaisa: tournament.entryFeePerPlayerPaisa,
            totalEntryFeePaisa,
            status: 'REGISTERED' as const,
            paymentStatus:
              totalEntryFeePaisa > 0 ? ('UNPAID' as const) : ('PAID' as const),
          };
          const result = existing
            ? await tx.tournamentParticipant.update({
                where: { id: existing.id },
                data,
              })
            : await tx.tournamentParticipant.create({
                data: { tournamentId, userId: request.auth!.userId, ...data },
              });
          const conversation = await tx.conversation.findUnique({
            where: { tournamentId },
            select: { id: true },
          });
          if (conversation)
            await tx.conversationMember.upsert({
              where: {
                conversationId_userId: {
                  conversationId: conversation.id,
                  userId: request.auth!.userId,
                },
              },
              create: {
                conversationId: conversation.id,
                userId: request.auth!.userId,
              },
              update: {},
            });
          await tx.notification.create({
            data: {
              userId: request.auth!.userId,
              type: 'TOURNAMENT',
              title: 'Team registration confirmed',
              body: `Your team ${data.teamName} is registered for ${tournament.title}.`,
              payload: { tournamentId, participantId: result.id },
            },
          });
          if (tournament.organizerUserId !== request.auth!.userId)
            await tx.notification.create({
              data: {
                userId: tournament.organizerUserId,
                type: 'TOURNAMENT',
                title: 'New team registered',
                body: `${data.teamName} registered for ${tournament.title}.`,
                payload: { tournamentId, participantId: result.id },
              },
            });
          return result;
        });
        response.status(201).json(apiSuccess(participant));
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    '/tournaments/:tournamentId/registration',
    authenticate,
    vendorOnly,
    async (request, response, next) => {
      const parsed = tournamentRegistrationSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const tournamentId = routeId(request, 'tournamentId');
        const updated = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "tournaments" WHERE "id" = ${tournamentId}::uuid FOR UPDATE`,
          );
          const tournament = await tx.tournament.findFirst({
            where: { id: tournamentId, organizerUserId: request.auth!.userId },
            select: {
              id: true,
              status: true,
              startsAt: true,
              maxTeams: true,
              registrationOpen: true,
              participants: {
                where: { status: 'REGISTERED' },
                select: { id: true },
              },
            },
          });
          if (!tournament)
            throw new HttpError(
              404,
              'TOURNAMENT_NOT_FOUND',
              'The tournament was not found.',
            );
          if (parsed.data.open) {
            if (
              tournament.status !== 'UPCOMING' ||
              tournament.startsAt <= new Date()
            ) {
              throw new HttpError(
                409,
                'REGISTRATION_CANNOT_REOPEN',
                'Registration can only be reopened before an upcoming tournament starts.',
              );
            }
            if (tournament.participants.length >= tournament.maxTeams) {
              throw new HttpError(
                409,
                'TOURNAMENT_FULL',
                'Registration cannot reopen because the tournament has reached capacity.',
              );
            }
          }
          return tx.tournament.update({
            where: { id: tournamentId },
            data: { registrationOpen: parsed.data.open },
          });
        });
        response
          .status(200)
          .json(
            apiSuccess({
              id: updated.id,
              status: updated.status,
              registrationOpen: updated.registrationOpen,
            }),
          );
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    '/tournaments/:tournamentId/teams/me',
    authenticate,
    playerOnly,
    async (request, response, next) => {
      try {
        const tournamentId = routeId(request, 'tournamentId');
        const result = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "tournaments" WHERE "id" = ${tournamentId}::uuid FOR UPDATE`,
          );
          const participant = await tx.tournamentParticipant.findUnique({
            where: {
              tournamentId_userId: {
                tournamentId,
                userId: request.auth!.userId,
              },
            },
          });
          if (!participant || participant.status !== 'REGISTERED')
            throw new HttpError(
              404,
              'TEAM_NOT_FOUND',
              'Your registered team was not found.',
            );
          const refundIds: string[] = [];
          if (participant.paymentStatus === 'PAID') {
            const payments = await tx.payment.findMany({
              where: {
                tournamentParticipantId: participant.id,
                status: 'SUCCEEDED',
              },
              select: { id: true, amountPaisa: true },
            });
            refundIds.push(...payments.map(payment => payment.id));
            if (payments.length) {
              await tx.payment.updateMany({
                where: { id: { in: payments.map(payment => payment.id) } },
                data: { status: 'REFUND_PENDING' },
              });
              await tx.paymentStatusAudit.createMany({
                data: payments.map(payment => ({
                  paymentId: payment.id,
                  actorUserId: request.auth!.userId,
                  previousStatus: 'SUCCEEDED' as const,
                  newStatus: 'REFUND_PENDING' as const,
                  amountPaisa: payment.amountPaisa,
                  reason: 'TOURNAMENT_TEAM_WITHDRAWN_REFUND_REQUIRED',
                })),
              });
            }
          }
          const unpaidPayments = await tx.payment.findMany({
            where: {
              tournamentParticipantId: participant.id,
              status: {
                in: [
                  'PENDING',
                  'PROCESSING',
                  'DUE_AT_VENUE',
                  'AWAITING_TRANSFER',
                  'PROOF_SUBMITTED',
                ],
              },
            },
            select: { id: true, status: true, amountPaisa: true },
          });
          if (unpaidPayments.length) {
            await tx.payment.updateMany({
              where: { id: { in: unpaidPayments.map(payment => payment.id) } },
              data: { status: 'CANCELLED' },
            });
            await tx.paymentStatusAudit.createMany({
              data: unpaidPayments.map(payment => ({
                paymentId: payment.id,
                actorUserId: request.auth!.userId,
                previousStatus: payment.status,
                newStatus: 'CANCELLED' as const,
                amountPaisa: payment.amountPaisa,
                reason: 'TOURNAMENT_TEAM_WITHDRAWN',
              })),
            });
          }
          const paid = participant.paymentStatus === 'PAID';
          await tx.tournamentParticipant.update({
            where: { id: participant.id },
            data: {
              status: 'WITHDRAWN',
              paymentStatus: paid ? 'REFUND_PENDING' : 'FAILED',
            },
          });
          const conversation = await tx.conversation.findUnique({
            where: { tournamentId },
            select: { id: true },
          });
          if (conversation)
            await tx.conversationMember.deleteMany({
              where: {
                conversationId: conversation.id,
                userId: request.auth!.userId,
              },
            });
          const refundNotifications = paid
            ? await settleSimulatedRefunds(tx, refundIds, request.auth!.userId)
            : [];
          return {
            withdrawn: true,
            refundStatus: !paid
              ? 'NOT_APPLICABLE'
              : refundNotifications.length === refundIds.length &&
                refundIds.length
              ? 'REFUNDED'
              : 'REFUND_PENDING',
            refundNotifications,
          };
        });
        const { refundNotifications, ...body } = result;
        publish(refundNotifications);
        response.status(200).json(apiSuccess(body));
      } catch (error) {
        next(error);
      }
    },
  );

  router.put(
    '/tournaments/:tournamentId/standings',
    authenticate,
    vendorOnly,
    async (request, response, next) => {
      const parsed = standingsSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const tournamentId = routeId(request, 'tournamentId');
        await syncTournamentStatuses(prisma);
        const tournament = await prisma.tournament.findFirst({
          where: { id: tournamentId, organizerUserId: request.auth!.userId },
        });
        if (!tournament)
          throw new HttpError(
            404,
            'TOURNAMENT_NOT_FOUND',
            'The tournament was not found.',
          );
        if (tournament.status === 'CANCELLED')
          throw new HttpError(
            409,
            'TOURNAMENT_CANCELLED',
            'Results cannot be saved for a cancelled tournament.',
          );
        const requestedStatus = parsed.data.status;
        if (requestedStatus && tournament.startsAt > new Date()) {
          throw new HttpError(
            409,
            'TOURNAMENT_NOT_STARTED',
            'A tournament becomes active at its start time and can only be completed after it starts.',
          );
        }
        if (requestedStatus === 'ACTIVE' && tournament.status === 'COMPLETED') {
          throw new HttpError(
            409,
            'TOURNAMENT_ALREADY_COMPLETED',
            'This tournament is already completed.',
          );
        }
        const participants = await prisma.tournamentParticipant.findMany({
          where: { tournamentId, status: 'REGISTERED' },
          select: { id: true },
        });
        const participantIds = new Set(participants.map(item => item.id));
        if (
          parsed.data.results.some(
            result => !participantIds.has(result.participantId),
          )
        )
          throw new HttpError(
            400,
            'INVALID_STANDING_PARTICIPANT',
            'Every result must refer to a registered participant in this tournament.',
          );
        const updated = await prisma.$transaction(async tx => {
          for (const result of parsed.data.results)
            await tx.tournamentParticipant.update({
              where: { id: result.participantId },
              data: { wins: result.wins, points: result.points },
            });
          if (requestedStatus === 'COMPLETED')
            await completeTournamentReservations(tx, tournamentId);
          const saved = await tx.tournament.update({
            where: { id: tournamentId },
            data: {
              ...(requestedStatus
                ? { status: requestedStatus, registrationOpen: false }
                : {}),
              ...(parsed.data.winnerTeamName
                ? { winnerTeamName: parsed.data.winnerTeamName }
                : {}),
            },
          });
          const completedNow =
            saved.status === 'COMPLETED' &&
            (requestedStatus === 'COMPLETED' || parsed.data.winnerTeamName);
          const notification =
            completedNow &&
            saved.prizeStatus !== 'PAID' &&
            (tournament.status !== 'COMPLETED' ||
              saved.winnerTeamName !== tournament.winnerTeamName)
              ? await assignTournamentPrize(tx, saved, saved.winnerTeamName)
              : null;
          return { saved, notification };
        });
        publish([updated.notification]);
        response
          .status(200)
          .json(
            apiSuccess({
              id: updated.saved.id,
              status: updated.saved.status,
              winnerTeamName: updated.saved.winnerTeamName,
            }),
          );
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/tournaments/:tournamentId/complete',
    authenticate,
    vendorOnly,
    async (request, response, next) => {
      const parsed = tournamentCompleteSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const tournamentId = routeId(request, 'tournamentId');
        await syncTournamentStatuses(prisma);
        const updated = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "tournaments" WHERE "id" = ${tournamentId}::uuid FOR UPDATE`,
          );
          const tournament = await tx.tournament.findFirst({
            where: { id: tournamentId, organizerUserId: request.auth!.userId },
            select: {
              id: true,
              title: true,
              status: true,
              startsAt: true,
              prizePaisa: true,
              prizeStatus: true,
              winnerTeamName: true,
              participants: {
                where: { status: 'REGISTERED' },
                select: { teamName: true },
              },
            },
          });
          if (!tournament)
            throw new HttpError(
              404,
              'TOURNAMENT_NOT_FOUND',
              'The tournament was not found.',
            );
          if (tournament.status === 'COMPLETED')
            throw new HttpError(
              409,
              'TOURNAMENT_ALREADY_COMPLETED',
              'This tournament is already completed.',
            );
          if (tournament.status === 'CANCELLED')
            throw new HttpError(
              409,
              'TOURNAMENT_CANCELLED',
              'A cancelled tournament cannot be completed.',
            );
          if (
            tournament.status !== 'ACTIVE' ||
            tournament.startsAt > new Date()
          ) {
            throw new HttpError(
              409,
              'TOURNAMENT_NOT_STARTED',
              'A tournament can be marked completed after its start time.',
            );
          }
          const winner = parsed.data.winnerTeamName;
          if (
            winner &&
            !tournament.participants.some(item => item.teamName === winner)
          ) {
            throw new HttpError(
              400,
              'INVALID_WINNER_TEAM',
              'The winner must be one of the registered teams.',
            );
          }
          await completeTournamentReservations(tx, tournamentId);
          const completed = await tx.tournament.update({
            where: { id: tournamentId },
            data: {
              status: 'COMPLETED',
              registrationOpen: false,
              ...(winner ? { winnerTeamName: winner } : {}),
            },
          });
          const notification = await assignTournamentPrize(
            tx,
            tournament,
            winner ?? tournament.winnerTeamName,
          );
          const fresh = await tx.tournament.findUnique({
            where: { id: tournamentId },
            select: { prizeStatus: true, prizeRecipientUserId: true },
          });
          return { tournament: completed, prize: fresh, notification };
        });
        publish([updated.notification]);
        response.status(200).json(
          apiSuccess({
            id: updated.tournament.id,
            status: updated.tournament.status,
            registrationOpen: updated.tournament.registrationOpen,
            winnerTeamName: updated.tournament.winnerTeamName,
            prizeStatus:
              updated.prize?.prizeStatus ?? updated.tournament.prizeStatus,
            prizeRecipientUserId: updated.prize?.prizeRecipientUserId ?? null,
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    '/tournaments/:tournamentId',
    authenticate,
    vendorOnly,
    async (request, response, next) => {
      const parsed = tournamentUpdateSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const tournamentId = routeId(request, 'tournamentId');
        const input = parsed.data;
        await syncTournamentStatuses(prisma);
        const now = new Date();
        const result = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "tournaments" WHERE "id" = ${tournamentId}::uuid FOR UPDATE`,
          );
          const tournament = await tx.tournament.findFirst({
            where: { id: tournamentId, organizerUserId: request.auth!.userId },
            include: {
              reservations: {
                where: {
                  source: 'TOURNAMENT',
                  status: { in: ['CONFIRMED', 'COMPLETED'] },
                },
                select: { id: true, courtId: true },
              },
              participants: {
                where: { status: 'REGISTERED' },
                select: { id: true, userId: true },
              },
            },
          });
          if (!tournament)
            throw new HttpError(
              404,
              'TOURNAMENT_NOT_FOUND',
              'The tournament was not found.',
            );
          if (tournament.status !== 'UPCOMING' || tournament.startsAt <= now) {
            throw new HttpError(
              409,
              'TOURNAMENT_LOCKED',
              'Only upcoming tournaments can be edited. Once it starts, record results instead.',
            );
          }
          const teams = tournament.participants.length;
          if (input.maxTeams !== undefined && input.maxTeams < teams) {
            throw new HttpError(
              409,
              'TOURNAMENT_MAX_TEAMS_TOO_SMALL',
              `${teams} teams have already registered.`,
            );
          }
          if (
            teams &&
            input.teamSize !== undefined &&
            input.teamSize !== tournament.teamSize
          ) {
            throw new HttpError(
              409,
              'TOURNAMENT_TEAM_SIZE_LOCKED',
              'Team size cannot change after teams have registered.',
            );
          }
          if (
            teams &&
            input.entryFeePerPlayerPaisa !== undefined &&
            input.entryFeePerPlayerPaisa !== tournament.entryFeePerPlayerPaisa
          ) {
            throw new HttpError(
              409,
              'TOURNAMENT_ENTRY_FEE_LOCKED',
              'The entry fee cannot change after teams have registered and been charged.',
            );
          }

          const startsAt = input.startsAt ?? tournament.startsAt;
          const endsAt = input.endsAt ?? tournament.endsAt;
          const currentCourtIds = [
            ...new Set(tournament.reservations.map(item => item.courtId)),
          ];
          const courtIds = input.courtIds ?? currentCourtIds;
          const scheduleChanged =
            startsAt.getTime() !== tournament.startsAt.getTime() ||
            endsAt.getTime() !== tournament.endsAt.getTime();
          const courtsChanged =
            input.courtIds !== undefined &&
            (input.courtIds.length !== currentCourtIds.length ||
              input.courtIds.some(id => !currentCourtIds.includes(id)));
          if (scheduleChanged || courtsChanged) {
            const orderedCourtIds = [...courtIds].sort();
            for (const courtId of orderedCourtIds) {
              await tx.$queryRaw<Array<{ id: string }>>(
                Prisma.sql`SELECT "id" FROM "courts" WHERE "id" = ${courtId}::uuid FOR UPDATE`,
              );
            }
            const courts = await tx.court.findMany({
              where: {
                id: { in: orderedCourtIds },
                venueId: tournament.venueId,
                sportId: tournament.sportId,
                isActive: true,
              },
              select: {
                id: true,
                venueId: true,
                hourlyPricePaisa: true,
                slotDurationMinutes: true,
                openingTime: true,
                closingTime: true,
                availableDays: true,
                venue: { select: { id: true, timeZone: true } },
              },
            });
            if (courts.length !== orderedCourtIds.length)
              throw new HttpError(
                400,
                'INVALID_TOURNAMENT_COURT',
                'Choose active courts for this sport at the tournament venue.',
              );
            for (const court of courts) {
              assertTournamentCourtSchedule(court, startsAt, endsAt);
              const [block, overlap] = await Promise.all([
                tx.courtBlock.findFirst({
                  where: {
                    courtId: court.id,
                    startsAt: { lt: endsAt },
                    endsAt: { gt: startsAt },
                  },
                  select: { id: true },
                }),
                tx.booking.findFirst({
                  where: {
                    courtId: court.id,
                    startsAt: { lt: endsAt },
                    endsAt: { gt: startsAt },
                    NOT: { tournamentId },
                    OR: [
                      { status: { in: ['CONFIRMED', 'COMPLETED'] } },
                      { status: 'PENDING_PAYMENT', holdExpiresAt: { gt: now } },
                    ],
                  },
                  select: { id: true },
                }),
              ]);
              if (block)
                throw new HttpError(
                  409,
                  'TOURNAMENT_COURT_BLOCKED',
                  'A selected court is blocked during the new tournament time.',
                );
              if (overlap)
                throw new HttpError(
                  409,
                  'TOURNAMENT_COURT_UNAVAILABLE',
                  'A selected court already has a booking during the new tournament time.',
                );
            }
            const removed = tournament.reservations.filter(
              item => !courtIds.includes(item.courtId),
            );
            if (removed.length)
              await tx.booking.updateMany({
                where: { id: { in: removed.map(item => item.id) } },
                data: {
                  status: 'CANCELLED',
                  paymentStatus: 'FAILED',
                  cancelledAt: now,
                },
              });
            const kept = tournament.reservations.filter(item =>
              courtIds.includes(item.courtId),
            );
            for (const reservation of kept)
              await tx.booking.update({
                where: { id: reservation.id },
                data: { startsAt, endsAt },
              });
            for (const court of courts.filter(
              item =>
                !kept.some(reservation => reservation.courtId === item.id),
            )) {
              await tx.booking.create({
                data: {
                  venueId: court.venueId,
                  courtId: court.id,
                  customerUserId: request.auth!.userId,
                  createdByUserId: request.auth!.userId,
                  tournamentId,
                  source: 'TOURNAMENT',
                  status: 'CONFIRMED',
                  paymentMode: 'PAY_AT_VENUE',
                  paymentStatus: 'PAID',
                  startsAt,
                  endsAt,
                  timeZone: court.venue.timeZone,
                  groundFeePaisa: 0,
                  addOnsTotalPaisa: 0,
                  totalPaisa: 0,
                  currency: 'PKR',
                  holdExpiresAt: null,
                },
              });
            }
          }

          const updated = await tx.tournament.update({
            where: { id: tournamentId },
            data: {
              ...(input.title !== undefined ? { title: input.title } : {}),
              ...(scheduleChanged ? { startsAt, endsAt } : {}),
              ...(input.maxTeams !== undefined
                ? { maxTeams: input.maxTeams }
                : {}),
              ...(input.teamSize !== undefined
                ? { teamSize: input.teamSize }
                : {}),
              ...(input.entryFeePerPlayerPaisa !== undefined
                ? { entryFeePerPlayerPaisa: input.entryFeePerPlayerPaisa }
                : {}),
              ...(input.prizePaisa !== undefined
                ? { prizePaisa: input.prizePaisa }
                : {}),
            },
          });
          if (input.title !== undefined)
            await tx.conversation.updateMany({
              where: { tournamentId },
              data: { title: input.title },
            });
          const changes = [
            input.title !== undefined && input.title !== tournament.title
              ? 'name'
              : null,
            scheduleChanged ? 'schedule' : null,
            courtsChanged ? 'courts' : null,
            input.prizePaisa !== undefined &&
            input.prizePaisa !== tournament.prizePaisa
              ? 'prize'
              : null,
            input.maxTeams !== undefined &&
            input.maxTeams !== tournament.maxTeams
              ? 'team limit'
              : null,
          ].filter((item): item is string => Boolean(item));
          const notifications = changes.length
            ? await Promise.all(
                tournament.participants.map(participant =>
                  tx.notification.create({
                    data: {
                      userId: participant.userId,
                      type: 'TOURNAMENT',
                      title: `${updated.title} was updated`,
                      body: `The organizer changed the ${changes.join(', ')}.`,
                      payload: { kind: 'TOURNAMENT_UPDATED', tournamentId },
                    },
                  }),
                ),
              )
            : [];
          const fresh = await tx.tournament.findUniqueOrThrow({
            where: { id: tournamentId },
            include: {
              venue: { select: { id: true, name: true, city: true } },
              sport: { select: { id: true, name: true, code: true } },
              organizer: { select: { id: true, name: true } },
              reservations: {
                where: { status: { not: 'CANCELLED' } },
                include: { court: { select: { id: true, name: true } } },
                orderBy: { startsAt: 'asc' },
              },
            },
          });
          return { tournament: fresh, notifications };
        });
        publish(result.notifications);
        const tournament = result.tournament;
        response.status(200).json(
          apiSuccess({
            ...tournament,
            startsAt: tournament.startsAt.toISOString(),
            endsAt: tournament.endsAt.toISOString(),
            createdAt: tournament.createdAt.toISOString(),
            updatedAt: tournament.updatedAt.toISOString(),
          }),
        );
      } catch (error) {
        next(mapScheduleConflict(error));
      }
    },
  );

  router.post(
    '/tournaments/:tournamentId/prize-payout',
    authenticate,
    vendorOnly,
    async (request, response, next) => {
      const parsed = prizePayoutSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const tournamentId = routeId(request, 'tournamentId');
        const result = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "tournaments" WHERE "id" = ${tournamentId}::uuid FOR UPDATE`,
          );
          const tournament = await tx.tournament.findFirst({
            where: { id: tournamentId, organizerUserId: request.auth!.userId },
            select: {
              id: true,
              title: true,
              status: true,
              prizePaisa: true,
              prizeStatus: true,
              prizeRecipientUserId: true,
              winnerTeamName: true,
            },
          });
          if (!tournament)
            throw new HttpError(
              404,
              'TOURNAMENT_NOT_FOUND',
              'The tournament was not found.',
            );
          if (tournament.status !== 'COMPLETED')
            throw new HttpError(
              409,
              'TOURNAMENT_NOT_COMPLETED',
              'Complete the tournament and choose a winner before paying the prize.',
            );
          if (tournament.prizePaisa <= 0)
            throw new HttpError(
              409,
              'NO_PRIZE',
              'This tournament has no prize to pay.',
            );
          if (tournament.prizeStatus === 'PAID')
            throw new HttpError(
              409,
              'PRIZE_ALREADY_PAID',
              'The prize has already been paid.',
            );
          let recipientUserId = tournament.prizeRecipientUserId;
          let winnerTeamName = tournament.winnerTeamName;
          if (parsed.data.winnerTeamName) {
            const chosen = await tx.tournamentParticipant.findFirst({
              where: {
                tournamentId,
                status: 'REGISTERED',
                teamName: parsed.data.winnerTeamName,
              },
              select: { userId: true },
            });
            if (!chosen)
              throw new HttpError(
                400,
                'INVALID_WINNER_TEAM',
                'The winner must be one of the registered teams.',
              );
            recipientUserId = chosen.userId;
            winnerTeamName = parsed.data.winnerTeamName;
          }
          if (!recipientUserId && winnerTeamName) {
            recipientUserId =
              (
                await tx.tournamentParticipant.findFirst({
                  where: {
                    tournamentId,
                    status: 'REGISTERED',
                    teamName: winnerTeamName,
                  },
                  select: { userId: true },
                })
              )?.userId ?? null;
          }
          if (!recipientUserId)
            throw new HttpError(
              409,
              'PRIZE_WINNER_REQUIRED',
              'Choose which registered team won before paying the prize.',
            );
          const paidAt = new Date();
          const updated = await tx.tournament.update({
            where: { id: tournamentId },
            data: {
              prizeStatus: 'PAID',
              prizeRecipientUserId: recipientUserId,
              prizePaidAt: paidAt,
              winnerTeamName,
              prizePayoutMethod: parsed.data.method,
              prizePayoutReference: parsed.data.reference ?? null,
            },
          });
          const methodLabel: Record<string, string> = {
            CASH: 'cash',
            BANK_TRANSFER: 'bank transfer',
            JAZZCASH: 'JazzCash',
            EASYPAISA: 'Easypaisa',
            OTHER: 'the agreed method',
          };
          const notification = await tx.notification.create({
            data: {
              userId: recipientUserId,
              type: 'TOURNAMENT',
              title: 'Prize paid',
              body: `PKR ${paisaToPKR(tournament.prizePaisa).toLocaleString(
                'en-PK',
              )} for winning ${tournament.title} was sent via ${
                methodLabel[parsed.data.method]
              }${
                parsed.data.reference ? ` (ref ${parsed.data.reference})` : ''
              }.`,
              payload: { kind: 'PRIZE_PAID', tournamentId },
            },
          });
          return { tournament: updated, notification };
        });
        publish([result.notification]);
        const tournament = result.tournament;
        response.status(200).json(
          apiSuccess({
            id: tournament.id,
            prizeStatus: tournament.prizeStatus,
            prizeRecipientUserId: tournament.prizeRecipientUserId,
            prizePaidAt: tournament.prizePaidAt?.toISOString() ?? null,
            prizePayoutMethod: tournament.prizePayoutMethod,
            prizePayoutReference: tournament.prizePayoutReference,
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/tournaments/:tournamentId/cancel',
    authenticate,
    vendorOnly,
    async (request, response, next) => {
      const parsed = tournamentCancelSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const tournamentId = routeId(request, 'tournamentId');
        const result = await prisma.$transaction(async tx => {
          await tx.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "tournaments" WHERE "id" = ${tournamentId}::uuid FOR UPDATE`,
          );
          const tournament = await tx.tournament.findFirst({
            where: {
              id: tournamentId,
              organizerUserId: request.auth!.userId,
              status: { in: ['UPCOMING', 'ACTIVE'] },
            },
            select: { id: true, title: true },
          });
          if (!tournament)
            throw new HttpError(
              404,
              'TOURNAMENT_NOT_FOUND',
              'The tournament was not found or already ended.',
            );
          await tx.tournament.update({
            where: { id: tournamentId },
            data: { status: 'CANCELLED', registrationOpen: false },
          });

          const participants = await tx.tournamentParticipant.findMany({
            where: { tournamentId, status: 'REGISTERED' },
            select: { id: true, userId: true, paymentStatus: true },
          });
          const participantUser = new Map(
            participants.map(participant => [
              participant.id,
              participant.userId,
            ]),
          );
          const bookings = await tx.booking.findMany({
            where: {
              tournamentId,
              status: { notIn: ['CANCELLED', 'COMPLETED'] },
            },
            select: { id: true },
          });
          const targetPayments = await tx.payment.findMany({
            where: {
              OR: [
                ...(participants.length
                  ? [
                      {
                        tournamentParticipantId: {
                          in: participants.map(participant => participant.id),
                        },
                      },
                    ]
                  : []),
                ...(bookings.length
                  ? [{ bookingId: { in: bookings.map(booking => booking.id) } }]
                  : []),
              ],
              status: {
                notIn: ['CANCELLED', 'EXPIRED', 'REFUNDED', 'REFUND_PENDING'],
              },
            },
            select: {
              id: true,
              status: true,
              amountPaisa: true,
              tournamentParticipantId: true,
              bookingId: true,
            },
          });
          const succeeded = targetPayments.filter(
            payment => payment.status === 'SUCCEEDED',
          );
          const cancelable = targetPayments.filter(
            payment => payment.status !== 'SUCCEEDED',
          );
          if (succeeded.length) {
            await tx.payment.updateMany({
              where: { id: { in: succeeded.map(payment => payment.id) } },
              data: { status: 'REFUND_PENDING' },
            });
            await tx.paymentStatusAudit.createMany({
              data: succeeded.map(payment => ({
                paymentId: payment.id,
                actorUserId: request.auth!.userId,
                previousStatus: 'SUCCEEDED' as const,
                newStatus: 'REFUND_PENDING' as const,
                amountPaisa: payment.amountPaisa,
                reason:
                  parsed.data.reason || 'TOURNAMENT_CANCELLED_REFUND_REQUIRED',
              })),
            });
          }
          if (cancelable.length) {
            await tx.payment.updateMany({
              where: { id: { in: cancelable.map(payment => payment.id) } },
              data: { status: 'CANCELLED' },
            });
            await tx.paymentStatusAudit.createMany({
              data: cancelable.map(payment => ({
                paymentId: payment.id,
                actorUserId: request.auth!.userId,
                previousStatus: payment.status,
                newStatus: 'CANCELLED' as const,
                amountPaisa: payment.amountPaisa,
                reason: parsed.data.reason || 'TOURNAMENT_CANCELLED',
              })),
            });
          }
          const refundedParticipantIds = new Set(
            succeeded
              .map(payment => payment.tournamentParticipantId)
              .filter((id): id is string => Boolean(id)),
          );
          for (const participant of participants)
            await tx.tournamentParticipant.update({
              where: { id: participant.id },
              data: {
                paymentStatus: refundedParticipantIds.has(participant.id)
                  ? 'REFUND_PENDING'
                  : 'FAILED',
              },
            });
          for (const booking of bookings) {
            const hasPaid = succeeded.some(
              payment => payment.bookingId === booking.id,
            );
            await tx.booking.update({
              where: { id: booking.id },
              data: {
                status: 'CANCELLED',
                paymentStatus: hasPaid ? 'REFUND_PENDING' : 'FAILED',
                cancelledAt: new Date(),
                holdExpiresAt: null,
              },
            });
          }
          const refundNotifications = await settleSimulatedRefunds(
            tx,
            succeeded.map(payment => payment.id),
            request.auth!.userId,
          );
          const playerNotifications = await Promise.all(
            participants
              .map(participant => participantUser.get(participant.id))
              .filter((userId): userId is string => Boolean(userId))
              .map(userId =>
                tx.notification.create({
                  data: {
                    userId,
                    type: 'TOURNAMENT',
                    title: `${tournament.title} was cancelled`,
                    body: parsed.data.reason
                      ? `The organizer cancelled it: ${parsed.data.reason}`
                      : 'The organizer cancelled this tournament.',
                    payload: { kind: 'TOURNAMENT_CANCELLED', tournamentId },
                  },
                }),
              ),
          );
          const refundStatus = !succeeded.length
            ? 'NOT_APPLICABLE'
            : refundNotifications.length === succeeded.length
            ? 'REFUNDED'
            : 'REFUND_PENDING';
          return {
            cancelled: true,
            refundStatus,
            notifications: [...refundNotifications, ...playerNotifications],
          };
        });
        const { notifications, ...body } = result;
        publish(notifications);
        response
          .status(200)
          .json(apiSuccess({ ...body, reason: parsed.data.reason ?? null }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/tournaments/:tournamentId/leaderboard',
    async (request, response, next) => {
      try {
        const tournamentId = routeId(request, 'tournamentId');
        const tournament = await prisma.tournament.findUnique({
          where: { id: tournamentId },
          select: { id: true },
        });
        if (!tournament)
          throw new HttpError(
            404,
            'TOURNAMENT_NOT_FOUND',
            'The tournament was not found.',
          );
        const results = await prisma.tournamentParticipant.findMany({
          where: { tournamentId, status: 'REGISTERED' },
          include: { user: { select: { id: true, name: true } } },
          orderBy: [
            { points: 'desc' },
            { wins: 'desc' },
            { user: { name: 'asc' } },
            { userId: 'asc' },
          ],
        });
        response
          .status(200)
          .json(
            apiSuccess(
              results.map((item, index) => ({
                rank: index + 1,
                userId: item.userId,
                playerName: item.user.name,
                teamName: item.teamName,
                wins: item.wins,
                points: item.points,
              })),
            ),
          );
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/leaderboards', async (request, response, next) => {
    const parsed = leaderboardQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      invalid(response, parsed.error.issues);
      return;
    }
    try {
      const groups = await prisma.tournamentParticipant.groupBy({
        by: ['userId', 'tournamentId'],
        where: {
          status: 'REGISTERED',
          tournament: {
            status: { not: 'CANCELLED' },
            ...(parsed.data.sportId ? { sportId: parsed.data.sportId } : {}),
          },
        },
        _sum: { wins: true, points: true },
      });
      if (!groups.length) {
        response.status(200).json(apiSuccess([]));
        return;
      }
      const [users, tournaments] = await Promise.all([
        prisma.user.findMany({
          where: { id: { in: [...new Set(groups.map(row => row.userId))] } },
          select: { id: true, name: true },
        }),
        prisma.tournament.findMany({
          where: {
            id: { in: [...new Set(groups.map(row => row.tournamentId))] },
          },
          select: { id: true, sport: { select: { id: true, name: true } } },
        }),
      ]);
      const names = new Map(users.map(user => [user.id, user.name]));
      const sportByTournamentId = new Map(
        tournaments.map(tournament => [tournament.id, tournament.sport]),
      );
      const totals = new Map<
        string,
        {
          userId: string;
          playerName: string;
          sportId: string;
          sport: string;
          wins: number;
          points: number;
        }
      >();
      groups.forEach(group => {
        const sport = sportByTournamentId.get(group.tournamentId);
        if (!sport) return;
        const key = `${group.userId}:${sport.id}`;
        const current = totals.get(key) ?? {
          userId: group.userId,
          playerName: names.get(group.userId) ?? '',
          sportId: sport.id,
          sport: sport.name,
          wins: 0,
          points: 0,
        };
        current.wins += group._sum.wins ?? 0;
        current.points += group._sum.points ?? 0;
        totals.set(key, current);
      });
      const ordered = [...totals.values()]
        .sort(
          (a, b) =>
            a.sport.localeCompare(b.sport) ||
            b.points - a.points ||
            b.wins - a.wins ||
            a.playerName.localeCompare(b.playerName) ||
            a.userId.localeCompare(b.userId),
        )
        .slice(0, parsed.data.limit)
        .map((item, index) => ({ rank: index + 1, ...item }));
      response.status(200).json(apiSuccess(ordered));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
