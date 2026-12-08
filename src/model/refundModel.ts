import { db } from '../db.js';
import { RefundStatus, type Prisma } from '../generated/prisma/client.js';
import { AppError } from '../lib/response.js';

/**
 * Akses data pengembalian dana.
 *
 * Dipisahkan dari bookingModel karena daftar yang dibaca di dashboard bukan lagi
 * per pesanan, melainkan antrean kewajiban bayar: "uang siapa yang masih harus
 * ditransfer balik".
 */
export const refundModel = {
  list(where: Prisma.BookingRefundWhereInput, skip: number, take: number) {
    return db.bookingRefund.findMany({
      where,
      orderBy: [{ status: 'asc' }, { dicatatPada: 'desc' }],
      skip,
      take,
      include: {
        booking: {
          select: {
            id: true,
            bookingCode: true,
            status: true,
            startDateTime: true,
            endDateTime: true,
            customer: { select: { id: true, fullName: true, phoneNumber: true } },
            vehicle: { select: { id: true, name: true, licensePlate: true } },
          },
        },
      },
    });
  },

  count(where: Prisma.BookingRefundWhereInput) {
    return db.bookingRefund.count({ where });
  },

  findByBookingCode(bookingCode: string) {
    return db.bookingRefund.findFirst({
      where: { booking: { bookingCode } },
      include: { booking: { select: { id: true, bookingCode: true } } },
    });
  },

  update(id: string, data: Prisma.BookingRefundUpdateInput) {
    return db.bookingRefund.update({
      where: { id },
      data,
      include: {
        booking: {
          select: {
            id: true,
            bookingCode: true,
            customer: { select: { id: true, fullName: true, phoneNumber: true } },
          },
        },
      },
    });
  },

  ringkasanAntrean() {
    return db.bookingRefund.groupBy({
      by: ['status'],
      _count: { _all: true },
      _sum: { nominal: true },
    });
  },

  claimAccountAtomic(input: {
    bookingId: string;
    bankName: string;
    accountNumber: string;
    accountHolderName: string;
    actorId: string;
  }) {
    return db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM booking_refunds WHERE bookingId = ${input.bookingId} FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new AppError(
          'REFUND_NOT_FOUND',
          'Pesanan ini tidak punya pengembalian dana yang perlu diklaim.',
          404,
        );
      }

      const current = await tx.bookingRefund.findUnique({
        where: { id: locked[0].id },
        include: { booking: { select: { bookingCode: true } } },
      });
      if (!current) {
        throw new AppError(
          'REFUND_NOT_FOUND',
          'Pesanan ini tidak punya pengembalian dana yang perlu diklaim.',
          404,
        );
      }

      if (current.status === RefundStatus.SELESAI) {
        throw new AppError(
          'REFUND_ALREADY_SETTLED',
          'Pengembalian dana pesanan ini sudah ditransfer kantor.',
          409,
        );
      }

      if (current.status !== RefundStatus.MENUNGGU) {
        throw new AppError(
          'REFUND_ALREADY_PROCESSED',
          'Pengembalian dana sedang diproses kantor sehingga rekening tujuan tidak lagi dapat diubah.',
          409,
        );
      }

      const nextStatus = current.danaTerverifikasi
        ? RefundStatus.DIPROSES
        : RefundStatus.MENUNGGU;

      const updated = await tx.bookingRefund.update({
        where: { id: current.id },
        data: {
          namaBank: input.bankName,
          nomorRekening: input.accountNumber,
          namaPemilik: input.accountHolderName,
          status: nextStatus,
        },
        include: {
          booking: {
            select: {
              id: true,
              bookingCode: true,
              customer: { select: { id: true, fullName: true, phoneNumber: true } },
            },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: input.actorId,
          action: 'CLAIM_REFUND_ACCOUNT',
          entityType: 'BookingRefund',
          entityId: current.id,
          metadata: {
            bookingCode: updated.booking.bookingCode,
            namaBank: input.bankName,
            nomorRekening: input.accountNumber,
            namaPemilik: input.accountHolderName,
            previousStatus: current.status,
            newStatus: updated.status,
          },
        },
      });

      return updated;
    });
  },
};
