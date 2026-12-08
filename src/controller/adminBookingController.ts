import type { NextFunction, Request, Response } from 'express';
import type { z } from 'zod';
import { BookingStatusActor, UserRole, type Prisma } from '../generated/prisma/client.js';
import { bookingModel, type AdminBookingDetail } from '../model/bookingModel.js';
import { computeBookingBlockers, resolveBookingSubStage } from '../lib/bookingStage.js';
import { AppError, sendSuccess } from '../lib/response.js';
import { toInternationalPhone } from '../lib/phone.js';
import { formatTanggalWit } from '../lib/waktuWit.js';
import { segarkanTautanPrivat } from '../lib/mediaService.js';
import { normalkanRefund } from '../lib/refund.js';
import { toClientDocument } from '../services/document.service.js';
import type {
  adminBookingQuerySchema,
  assignDriverSchema,
  createLineItemSchema,
  updateBookingStatusSchema,
} from '../validators/bookingSchemas.js';

/**
 * Controller pengelolaan pesanan sisi admin.
 *
 * Menopang layar Antrean Pesanan dan Detail Pemesanan pada dashboard: daftar
 * berpaginasi, detail beserta payload WhatsApp, perubahan status dengan
 * konfirmasi tarif, dan penugasan supir.
 *
 * Aturan bisnis modul ini ada di sini; bentuk query dan transaksinya ada di
 * `bookingModel`. Semua kegagalan diteruskan lewat `next(error)` supaya
 * ditangani satu kali oleh errorHandler global.
 *
 * Aturan penolakan penugasan supir dijaga di sini: supir harus berstatus SIAGA,
 * tidak sedang terikat pesanan lain, jadwalnya tidak bentrok, dan hanya pesanan
 * bertipe WITH_DRIVER yang boleh ditugaskan supir.
 */

/**
 * Data minimum yang dibutuhkan draf WhatsApp. Sengaja lebih sempit daripada
 * `AdminBookingDetail` supaya fungsi ini juga bisa dipakai untuk hasil konfirmasi
 * dan penugasan supir, yang tidak membawa riwayat status.
 */
type WhatsAppIntentSource = Pick<
  AdminBookingDetail,
  'bookingCode' | 'status' | 'quotedAmount' | 'finalAmount' | 'startDateTime' | 'endDateTime'
> & {
  customer: Pick<AdminBookingDetail['customer'], 'fullName' | 'phoneNumber'>;
  vehicle: { name: string; licensePlate: string };
};

/** Menyusun draf pesan konfirmasi beserta tautan WhatsApp yang dikirim staf ke pelanggan. */
function buildWhatsAppIntent(booking: WhatsAppIntentSource): { message: string; url: string } {
  const phone = booking.customer.phoneNumber ? toInternationalPhone(booking.customer.phoneNumber) : '';
  const startStr = formatTanggalWit(booking.startDateTime);
  const endStr = formatTanggalWit(booking.endDateTime);
  const nominalTagihan = booking.finalAmount ?? booking.quotedAmount;
  const tarifStr =
    nominalTagihan !== null
      ? `Rp ${Number(nominalTagihan).toLocaleString('id-ID')}`
      : 'Menunggu konfirmasi';

  const message =
    `Halo Kak ${booking.customer.fullName},\n` +
    `Konfirmasi pesanan sewa mobil di CV. Mobil Juragan Merauke:\n\n` +
    `• Kode Booking: ${booking.bookingCode}\n` +
    `• Armada: ${booking.vehicle.name} (${booking.vehicle.licensePlate})\n` +
    `• Jadwal Sewa: ${startStr} s.d. ${endStr}\n` +
    `• Status: ${booking.status}\n` +
    `• Tarif Sewa: ${tarifStr}\n\n` +
    `Silakan balas pesan ini jika ada pertanyaan atau penyesuaian jadwal. Terima kasih!`;

  const url = `https://api.whatsapp.com/send?phone=${phone}&text=${encodeURIComponent(message)}`;

  return { message, url };
}

/** Penulis riwayat status memakai peran pelaku, bukan peran tetap. */
function actorOf(role: string): BookingStatusActor {
  return role === UserRole.SUPER_ADMIN ? BookingStatusActor.SUPER_ADMIN : BookingStatusActor.ADMIN;
}

/**
 * Menyeragamkan kontrak respons booking sisi admin:
 * - konversi nilai Decimal (`quotedAmount`, `finalAmount`, `refund`) menjadi angka bulat `number`
 * - tanda tangan ulang tautan dokumen & bukti transfer (`segarkanTautanMedia`)
 * - penguraian `rejectionTargets` dokumen (`toClientDocument`)
 * - penyertaan `blockers`
 */
async function formatAdminBooking<
  T extends {
    status: any;
    rentalType: any;
    tariffStatus: any;
    quotedAmount: { toString(): string } | number | null;
    finalAmount?: { toString(): string } | number | null;
    document?: {
      status: any;
      statementLetterUrl?: string | null;
      ktpUrl?: string | null;
      simUrl?: string | null;
      rejectionReason?: string | null;
      rejectionTargets?: string | null;
    } | null;
    payment?: {
      status: any;
      proofImageUrl?: string | null;
    } | null;
    refund?: {
      totalDibayar: unknown;
      potongan: unknown;
      nominal: unknown;
    } | null;
    vehicle?: {
      operationalStatus?: any;
    } | null;
  },
>(booking: T) {
  const document = booking.document
    ? toClientDocument({
        ...booking.document,
        statementLetterUrl: segarkanTautanPrivat(
          booking.document.statementLetterUrl,
          'STATEMENT_LETTER',
        ),
        ktpUrl: segarkanTautanPrivat(booking.document.ktpUrl, 'KTP'),
        simUrl: segarkanTautanPrivat(booking.document.simUrl, 'SIM'),
      })
    : (booking.document ?? null);

  const payment = booking.payment
    ? {
        ...booking.payment,
        proofImageUrl: segarkanTautanPrivat(booking.payment.proofImageUrl, 'PAYMENT_PROOF'),
      }
    : (booking.payment ?? null);

  const quotedAmount =
    booking.quotedAmount !== null && booking.quotedAmount !== undefined
      ? Math.round(Number(booking.quotedAmount))
      : null;

  const finalAmount =
    booking.finalAmount !== null && booking.finalAmount !== undefined
      ? Math.round(Number(booking.finalAmount))
      : null;

  return {
    ...booking,
    subStage: resolveBookingSubStage(booking.status, booking.payment?.status),
    quotedAmount,
    finalAmount,
    document,
    payment,
    refund: normalkanRefund(booking.refund),
    blockers: computeBookingBlockers({
      status: booking.status,
      rentalType: booking.rentalType,
      tariffStatus: booking.tariffStatus,
      quotedAmount: booking.quotedAmount !== null ? String(booking.quotedAmount) : null,
      document: booking.document ?? null,
      payment: booking.payment ?? null,
      vehicle:
        booking.vehicle && booking.vehicle.operationalStatus
          ? { operationalStatus: booking.vehicle.operationalStatus }
          : null,
    }),
  };
}

export const adminBookingController = {
  /**
   * GET /api/v1/admin/bookings
   * Mengambil daftar antrean pemesanan sewa mobil dengan pagination, pencarian, dan filter status.
   */
  async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { page, limit, status, search } = req.query as unknown as z.infer<
        typeof adminBookingQuerySchema
      >;

      const whereClause: Prisma.BookingWhereInput = {};

      if (status) {
        whereClause.status = status;
      }

      /* Pencarian menyentuh kode booking, nama pelanggan, dan armada sekaligus,
         karena staf di loket sering menerima salah satu dari ketiganya. */
      if (search && search.trim() !== '') {
        const q = search.trim();
        whereClause.OR = [
          { bookingCode: { contains: q } },
          { customer: { fullName: { contains: q } } },
          { customer: { phoneNumber: { contains: q } } },
          { vehicle: { name: { contains: q } } },
          { vehicle: { licensePlate: { contains: q } } },
        ];
      }

      const totalItems = await bookingModel.countByFilter(whereClause);
      const totalPages = Math.ceil(totalItems / limit) || 1;
      const skip = (page - 1) * limit;

      const bookings = await bookingModel.listPaged({ where: whereClause, skip, take: limit });
      const items = await Promise.all(bookings.map((b) => formatAdminBooking(b)));

      sendSuccess(res, {
        items,
        pagination: {
          page,
          limit,
          totalItems,
          totalPages,
        },
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * GET /api/v1/admin/bookings/:id
   * Mengambil detail pesanan tertentu beserta histori status dan payload WhatsApp intent.
   */
  async detail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;

      const booking = await bookingModel.findAdminDetail(id);

      if (!booking) {
        throw new AppError(
          'BOOKING_NOT_FOUND',
          `Pesanan dengan pengenal '${id}' tidak ditemukan.`,
          404,
        );
      }

      const formatted = await formatAdminBooking(booking);

      sendSuccess(res, {
        ...formatted,
        whatsappIntent: buildWhatsAppIntent(booking),
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * PATCH /api/v1/admin/bookings/:id/status
   * Memperbarui status pemesanan, konfirmasi tarif sewa, serta mencatat history dan audit log staf.
   */
  async updateStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { status: nextStatus, note } = req.body as z.infer<
        typeof updateBookingStatusSchema
      >;
      const staffUser = req.user!;

      const result = await bookingModel.updateStatusWithHistoryAndAudit({
        id,
        nextStatus,
        note: note ?? null,
        actorUserId: staffUser.userId,
        actor: actorOf(staffUser.role),
        actorFullName: staffUser.fullName,
        actorRole: staffUser.role,
      });

      if (result === null) {
        throw new AppError('BOOKING_NOT_FOUND', `Pesanan dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (result.kind === 'conflict') {
        throw new AppError(
          'BOOKING_CONFLICT',
          `Tidak dapat mengonfirmasi pesanan karena armada '${result.booking.vehicle.name}' telah memiliki jadwal sewa aktif lain pada rentang tanggal tersebut.`,
          409,
        );
      }

      if (result.kind === 'driver_required') {
        throw new AppError(
          'DRIVER_REQUIRED',
          'Booking dengan supir harus punya supir terpilih sebelum bisa dikonfirmasi. Tugaskan supir lebih dulu.',
          409,
        );
      }

      if (result.kind === 'documents_unverified') {
        throw new AppError(
          'DOCUMENTS_UNVERIFIED',
          'Booking lepas kunci harus memiliki seluruh dokumen (e-KTP, SIM A, Surat Pernyataan) yang telah diverifikasi staf sebelum permintaan diterima dan tarif ditetapkan.',
          409,
        );
      }

      if (result.kind === 'tariff_required') {
        throw new AppError(
          'TARIFF_REQUIRED',
          'Tarif pesanan ini tidak bisa dihitung dari katalog. Periksa harga sewa unit dan tarif supir global.',
          409,
        );
      }

      /* Armada tidak boleh diserahkan sebelum pembayarannya diverifikasi admin.
         Tanpa pemeriksaan ini pesanan bisa masuk masa sewa berjalan padahal
         belum ada dana yang masuk. */
      if (result.kind === 'payment_unverified') {
        throw new AppError(
          'PAYMENT_NOT_VERIFIED',
          'Pembayaran pesanan ini belum diverifikasi. Verifikasi bukti pembayaran lebih dulu sebelum menyerahkan armada.',
          409,
        );
      }

      const formatted = await formatAdminBooking(result.booking);

      sendSuccess(res, {
        ...formatted,
        /* Rincian tarif ikut dikirim supaya dashboard bisa menampilkan asal angka
           (harga sewa, jasa supir) tanpa menghitung ulang di klien. */
        tariffBreakdown: result.kind === 'ok' ? result.komponenTarif : null,
        whatsappIntent: buildWhatsAppIntent(result.booking),
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * PATCH /api/v1/admin/bookings/:id/driver
   * Menugaskan supir ke pesanan sewa bertipe WITH_DRIVER. Dalam satu transaksi:
   * supir diikat ke pesanan, kesiapannya menjadi SEDANG_TUGAS, riwayat dan audit log ditulis.
   */
  async assignDriver(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { driverId, note } = req.body as z.infer<typeof assignDriverSchema>;
      const staffUser = req.user!;

      const result = await bookingModel.assignDriverWithAudit({
        id,
        driverId,
        note: note ?? null,
        actorUserId: staffUser.userId,
        actor: actorOf(staffUser.role),
        actorFullName: staffUser.fullName,
        actorRole: staffUser.role,
      });

      if (result === null) {
        throw new AppError('BOOKING_NOT_FOUND', `Pesanan dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (result.kind === 'not_with_driver') {
        throw new AppError(
          'BOOKING_NOT_WITH_DRIVER',
          'Pesanan ini bertipe lepas kunci, jadi tidak memakai supir.',
          409,
        );
      }

      if (result.kind === 'not_assignable') {
        throw new AppError(
          'BOOKING_NOT_ASSIGNABLE',
          `Pesanan berstatus ${result.booking.status} sudah tidak bisa ditugaskan ke supir.`,
          409,
        );
      }

      if (result.kind === 'driver_not_found') {
        throw new AppError(
          'DRIVER_NOT_FOUND',
          `Supir dengan pengenal '${driverId}' tidak ditemukan di roster.`,
          404,
        );
      }

      if (result.kind === 'driver_inactive') {
        throw new AppError(
          'DRIVER_INACTIVE',
          `Supir '${result.driver.fullName}' sudah nonaktif.`,
          409,
        );
      }

      if (result.kind === 'driver_not_available') {
        throw new AppError(
          'DRIVER_NOT_AVAILABLE',
          `Supir '${result.driver.fullName}' sedang berstatus LIBUR, ubah kesiapannya lebih dulu.`,
          409,
        );
      }

      if (result.kind === 'driver_already_assigned') {
        throw new AppError(
          'DRIVER_ALREADY_ASSIGNED',
          `Supir '${result.driver.fullName}' sudah terikat pesanan ${result.clashingBooking.bookingCode} pada rentang tanggal yang bertabrakan.`,
          409,
        );
      }

      const formatted = await formatAdminBooking(result.booking);

      sendSuccess(res, {
        ...formatted,
        whatsappIntent: buildWhatsAppIntent(result.booking),
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * POST /api/v1/admin/bookings/:id/line-items
   *
   * Menambah penyesuaian biaya manual pada satu pesanan.
   *
   * Sebelumnya isian ini hanya menambah baris di state React: deskripsi, nominal,
   * dan justifikasi audit yang wajib diisi hilang begitu halaman dimuat ulang,
   * tanpa jejak apa pun. Sekarang barisnya benar-benar tersimpan, dan audit log
   * mencatat siapa yang menambahkannya beserta alasannya.
   */
  async createLineItem(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const staffUser = req.user!;
      const { id } = req.params;
      const payload = req.body as z.infer<typeof createLineItemSchema>;

      const hasil = await bookingModel.createLineItem({
        bookingId: id,
        kategori: payload.kategori,
        deskripsi: payload.deskripsi,
        nominal: payload.nominal,
        arah: payload.arah,
        justifikasi: payload.justifikasi,
        actorUserId: staffUser.userId,
      });

      if (hasil.kind === 'not_found') {
        throw new AppError(
          'BOOKING_NOT_FOUND',
          `Pesanan dengan pengenal '${id}' tidak ditemukan.`,
          404,
        );
      }

      if (hasil.kind === 'wrong_stage') {
        throw new AppError(
          'LINE_ITEM_WRONG_STAGE',
          'Penyesuaian biaya hanya bisa ditambahkan saat pesanan berada di tahap penetapan tarif.',
          409,
          { status: hasil.status },
        );
      }

      if (hasil.kind === 'invalid_total') {
        throw new AppError(
          'INVALID_FINAL_AMOUNT',
          'Penyesuaian pengurangan tidak boleh membuat total tagihan menjadi nol atau negatif.',
          400,
        );
      }

      sendSuccess(
        res,
        {
          id: hasil.item.id,
          bookingId: hasil.bookingId,
          kategori: hasil.item.kategori,
          deskripsi: hasil.item.deskripsi,
          nominal: hasil.item.nominal.toString(),
          arah: hasil.item.arah,
          justifikasi: hasil.item.justifikasi,
          createdAt: hasil.item.createdAt,
        },
        201,
      );
    } catch (error) {
      next(error);
    }
  },

  /**
   * DELETE /api/v1/admin/bookings/:id/line-items/:lineItemId
   *
   * Membatalkan penyesuaian biaya. Barisnya tidak dihapus — penyesuaian yang
   * sudah pernah menagih pelanggan harus tetap bisa ditelusuri.
   */
  async cancelLineItem(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const staffUser = req.user!;
      const { id, lineItemId } = req.params;

      const hasil = await bookingModel.cancelLineItem({
        bookingId: id,
        lineItemId,
        actorUserId: staffUser.userId,
      });

      if (hasil.kind === 'not_found') {
        throw new AppError(
          'LINE_ITEM_NOT_FOUND',
          `Penyesuaian biaya '${lineItemId}' tidak ditemukan pada pesanan '${id}'.`,
          404,
        );
      }

      if (hasil.kind === 'already_cancelled') {
        throw new AppError(
          'LINE_ITEM_ALREADY_CANCELLED',
          'Penyesuaian biaya ini sudah dibatalkan sebelumnya.',
          409,
        );
      }

      if (hasil.kind === 'wrong_stage') {
        throw new AppError(
          'LINE_ITEM_WRONG_STAGE',
          'Penyesuaian biaya hanya bisa diubah saat pesanan berada di tahap penetapan tarif.',
          409,
          { status: hasil.status },
        );
      }

      if (hasil.kind === 'invalid_total') {
        throw new AppError(
          'INVALID_FINAL_AMOUNT',
          'Pembatalan penyesuaian tambah ini akan membuat total tagihan menjadi nol atau negatif.',
          400,
        );
      }

      sendSuccess(res, {
        id: hasil.item.id,
        bookingId: hasil.item.bookingId,
        dibatalkanPada: hasil.item.dibatalkanPada,
      });
    } catch (error) {
      next(error);
    }
  },
};
