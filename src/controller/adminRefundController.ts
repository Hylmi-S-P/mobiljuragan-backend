import type { NextFunction, Request, Response } from 'express';
import { db } from '../db.js';
import { PaymentStatus, RefundStatus, type Prisma } from '../generated/prisma/client.js';
import { refundModel } from '../model/refundModel.js';
import { AppError, sendSuccess } from '../lib/response.js';
import { hitungNominalRefund, normalkanRefund, type PembatalOleh } from '../lib/refund.js';
import { listRefundQuerySchema, updateRefundSchema } from '../validators/refundSchemas.js';

/**
 * Antrean pengembalian dana untuk pesanan yang dibatalkan setelah dibayar.
 *
 * Catatan refund dibuat otomatis saat pesanan batal/ditolak, sehingga daftar ini
 * adalah to-do kantor: transfer balik uangnya lalu tutup barisnya dengan bukti.
 */
export const adminRefundController = {
  async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const query = listRefundQuerySchema.parse(req.query);
      const where: Prisma.BookingRefundWhereInput = {};

      if (query.status) where.status = query.status;
      if (query.search) {
        const cari = query.search.trim();
        where.OR = [
          { booking: { bookingCode: { contains: cari } } },
          { booking: { customer: { fullName: { contains: cari } } } },
          { booking: { customer: { phoneNumber: { contains: cari } } } },
          { namaPemilik: { contains: cari } },
          { nomorRekening: { contains: cari } },
        ];
      }

      const [items, total] = await Promise.all([
        refundModel.list(where, (query.page - 1) * query.limit, query.limit),
        refundModel.count(where),
      ]);

      sendSuccess(res, {
        items: items.map((item) => normalkanRefund(item)),
        meta: {
          page: query.page,
          limit: query.limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / query.limit)),
        },
      });
    } catch (error) {
      next(error);
    }
  },

  /** Ringkasan untuk badge dashboard: berapa baris menunggu dan total nominalnya. */
  async summary(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const grup = await refundModel.ringkasanAntrean();
      const hasil = grup.map((baris) => ({
        status: baris.status,
        jumlah: baris._count._all,
        totalNominal: Number(baris._sum.nominal ?? 0),
      }));

      sendSuccess(res, {
        menunggu: hasil.find((h) => h.status === RefundStatus.MENUNGGU) ?? {
          status: RefundStatus.MENUNGGU,
          jumlah: 0,
          totalNominal: 0,
        },
        diproses: hasil.find((h) => h.status === RefundStatus.DIPROSES) ?? {
          status: RefundStatus.DIPROSES,
          jumlah: 0,
          totalNominal: 0,
        },
        selesai: hasil.find((h) => h.status === RefundStatus.SELESAI) ?? {
          status: RefundStatus.SELESAI,
          jumlah: 0,
          totalNominal: 0,
        },
      });
    } catch (error) {
      next(error);
    }
  },

  async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const body = updateRefundSchema.parse(req.body);

      const updated = await db.$transaction(async (tx) => {
        const refundRef = await tx.bookingRefund.findFirst({
          where: { OR: [{ id }, { booking: { bookingCode: id } }] },
          select: { id: true, paymentId: true },
        });

        if (!refundRef) {
          throw new AppError(
            'REFUND_NOT_FOUND',
            `Catatan pengembalian dana '${id}' tidak ditemukan.`,
            404,
          );
        }

        // Urutan lock konsisten: payments -> booking_refunds
        if (refundRef.paymentId) {
          await tx.$queryRaw`
            SELECT id FROM payments WHERE id = ${refundRef.paymentId} FOR UPDATE
          `;
        }
        await tx.$queryRaw`
          SELECT id FROM booking_refunds WHERE id = ${refundRef.id} FOR UPDATE
        `;

        const refund = await tx.bookingRefund.findUnique({ where: { id: refundRef.id } });
        if (!refund) {
          throw new AppError(
            'REFUND_NOT_FOUND',
            `Catatan pengembalian dana '${id}' tidak ditemukan.`,
            404,
          );
        }

        // Refund berstatus SELESAI bersifat final mutlak dan tidak boleh diubah lagi.
        if (refund.status === RefundStatus.SELESAI) {
          throw new AppError(
            'REFUND_ALREADY_SETTLED',
            'Pengembalian dana ini sudah ditutup dan tidak dapat diubah kembali.',
            409,
          );
        }

        if (!refund.danaTerverifikasi && body.konfirmasiDana === undefined) {
          throw new AppError(
            'REFUND_FUNDS_NOT_VERIFIED',
            'Dana masuk belum dikonfirmasi. Konfirmasi mutasi dana masuk terlebih dahulu sebelum memproses pengembalian dana.',
            409,
          );
        }

        const data: Prisma.BookingRefundUpdateInput = {};
        let alasanBerjalan = refund.alasan;

        if (body.konfirmasiDana !== undefined) {
          if (refund.danaTerverifikasi) {
            throw new AppError(
              'REFUND_FUNDS_ALREADY_CONFIRMED',
              'Dana pengembalian ini sudah pernah dikonfirmasi.',
              409,
            );
          }

          if (body.konfirmasiDana) {
            const hitungan = hitungNominalRefund(
              Number(refund.totalDibayar),
              refund.dibatalkanOleh as PembatalOleh,
            );
            data.danaTerverifikasi = true;
            data.potongan = hitungan.potongan;
            data.nominal = hitungan.nominal;
          } else {
            if (body.nominal !== undefined && body.nominal > 0) {
              throw new AppError(
                'REFUND_NO_FUNDS_NOMINAL',
                'Nominal pengembalian harus 0 ketika dana masuk dinyatakan tidak ditemukan.',
                400,
              );
            }
            data.potongan = 0;
            data.nominal = 0;
            data.status = RefundStatus.SELESAI;
            data.diselesaikanPada = new Date();
            alasanBerjalan = alasanBerjalan
              ? `${alasanBerjalan} | Dana tidak ditemukan di mutasi bank.`
              : 'Dana tidak ditemukan di mutasi bank.';
            data.alasan = alasanBerjalan;
          }
        }

        if (body.nominal !== undefined && body.konfirmasiDana !== false) {
          if (body.nominal < 0 || body.nominal > Number(refund.totalDibayar)) {
            throw new AppError(
              'REFUND_EXCEEDS_PAYMENT',
              `Nominal pengembalian (${body.nominal}) melebihi uang yang diterima (${Number(refund.totalDibayar)}).`,
              400,
            );
          }
          data.nominal = body.nominal;
          data.potongan = Math.max(0, Number(refund.totalDibayar) - body.nominal);
        }

        if (body.namaBank !== undefined) data.namaBank = body.namaBank;
        if (body.nomorRekening !== undefined) data.nomorRekening = body.nomorRekening;
        if (body.namaPemilik !== undefined) data.namaPemilik = body.namaPemilik;

        if (body.buktiMediaId !== undefined) {
          const buktiId = body.buktiMediaId.trim();
          if (!buktiId) {
            data.buktiMediaId = null;
          } else {
            if (
              !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
                buktiId,
              )
            ) {
              throw new AppError('MEDIA_INVALID', 'ID media bukti transfer tidak valid.', 400);
            }
            const media = await tx.mediaObject.findUnique({ where: { id: buktiId } });
            if (!media) {
              throw new AppError('MEDIA_NOT_FOUND', 'Berkas bukti transfer tidak ditemukan.', 404);
            }
            if (media.kategori !== 'PAYMENT_PROOF') {
              throw new AppError(
                'MEDIA_CATEGORY_MISMATCH',
                'Berkas media harus berkategori bukti transfer.',
                400,
              );
            }
            data.buktiMediaId = media.id;
          }
        }

        if (body.catatan !== undefined) {
          alasanBerjalan = alasanBerjalan
            ? `${alasanBerjalan} | Catatan admin: ${body.catatan}`
            : body.catatan;
          data.alasan = alasanBerjalan;
        }

        const nomorRekeningTerisi = Boolean(
          (body.nomorRekening ?? refund.nomorRekening)?.trim(),
        );

        if (body.status !== undefined && body.konfirmasiDana === undefined) {
          const adaBuktiMedia =
            data.buktiMediaId !== undefined
              ? Boolean(data.buktiMediaId)
              : Boolean(refund.buktiMediaId);
          if (body.status === RefundStatus.SELESAI && !adaBuktiMedia && !body.catatan) {
            throw new AppError(
              'REFUND_PROOF_OR_NOTE_REQUIRED',
              'Menutup pengembalian dana wajib menyertakan bukti transfer atau catatan penyelesaian.',
              400,
            );
          }
          data.status = body.status;
          data.diselesaikanPada = body.status === RefundStatus.SELESAI ? new Date() : null;
        } else if (
          refund.status === RefundStatus.MENUNGGU &&
          data.status === undefined &&
          nomorRekeningTerisi
        ) {
          data.status = RefundStatus.DIPROSES;
        }

        // Update Payment ke REFUNDED hanya setelah seluruh validasi lolos.
        if (body.konfirmasiDana === true && refund.paymentId) {
          await tx.payment.update({
            where: { id: refund.paymentId },
            data: { status: PaymentStatus.REFUNDED },
          });
        }

        const saved = await tx.bookingRefund.update({
          where: { id: refund.id },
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

        await tx.auditLog.create({
          data: {
            actorId: req.user?.userId ?? null,
            action: 'UPDATE_REFUND',
            entityType: 'BookingRefund',
            entityId: refund.id,
            metadata: {
              bookingCode: saved.booking.bookingCode,
              nominal: Number(saved.nominal),
              status: saved.status,
              catatan: body.catatan ?? null,
            },
          },
        });

        return saved;
      });

      sendSuccess(res, normalkanRefund(updated));
    } catch (error) {
      next(error);
    }
  },
};
