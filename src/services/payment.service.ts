import { db } from '../db.js';
import {
  BookingStatus,
  BookingStatusActor,
  DocumentDeadlineState,
  DocumentStatus,
  DriverReadiness,
  OperationalStatus,
  PaymentMethod,
  PaymentStatus,
  RefundStatus,
  RentalType,
  UserRole,
  Prisma,
} from '../generated/prisma/client.js';
import { AppError } from '../lib/response.js';
import { BOOKING_BLOCKING_STATUSES, isFinalBookingStatus } from '../lib/bookingStage.js';
import { hitungNominalRefund, jenisRefund } from '../lib/refund.js';
import { ticketModel } from '../model/ticketModel.js';
import { generateDynamicQris } from '../utils/qris.js';
import {
  ekstrakMediaId,
  hapusMediaJikaYatim,
  segarkanTautanPrivat,
  simpanMediaDariBase64,
  tautanStabil,
  validasiKepemilikanMedia,
} from '../lib/mediaService.js';

/** Identitas pemanggil yang sudah lolos `requireAuth`. */
export type PaymentActor = { userId: string; role: UserRole };

/**
 * Memastikan pemanggil berhak menyentuh pembayaran ini.
 *
 * Staf dan admin boleh melihat seluruh pembayaran karena tugasnya memverifikasi.
 * Pelanggan hanya boleh menyentuh pembayaran milik pemesanannya sendiri.
 */
function pastikanBolehAkses(customerId: string, actor: PaymentActor): void {
  const staf = actor.role === UserRole.SUPER_ADMIN || actor.role === UserRole.ADMIN;
  if (staf) return;

  if (customerId !== actor.userId) {
    throw new AppError(
      'FORBIDDEN',
      'Anda tidak memiliki hak akses untuk pembayaran pesanan ini.',
      403,
    );
  }
}

export interface CreatePaymentParams {
  bookingId: string;
  method: PaymentMethod;
  notes?: string;
  actorUserId?: string;
}

export interface UploadProofParams {
  /**
   * Bukti transfer. Boleh berupa salah satu:
   *
   * - `mediaId` hasil unggahan ke `/api/v1/media` (cara baru, paling ringkas);
   * - data URL Base64 (cara lama, masih diterima supaya APK yang sudah beredar
   *   tidak rusak — isinya dinormalkan sharp lalu disimpan sebagai media);
   * - tautan `/api/v1/media/...` yang sudah jadi.
   *
   * Yang tidak diterima adalah alamat sembarang di internet, karena bukti
   * transfer harus berada di penyimpanan kita sendiri agar bisa dipercaya.
   */
  proofImageUrl?: string;
  proofMediaId?: string;
  senderAccount?: string;
  bankName?: string;
  actorUserId?: string;
}

export interface AdminVerifyParams {
  action: 'APPROVE' | 'REJECT';
  notes?: string;
  verifierUserId: string;
  verifierName?: string;
  acknowledgedBy?: string;
  acknowledgedAt?: Date;
  /* Hanya untuk REJECT: batalkan pesanan sekaligus, bukan sekadar menolak bukti
     bayar. Dipakai saat ada indikasi penipuan sehingga pesanan tidak boleh
     dibiarkan hidup menunggu unggahan ulang. */
  cancelBooking?: boolean;
}

const paymentVehicleSummary = {
  select: {
    id: true,
    externalId: true,
    name: true,
    licensePlate: true,
    brand: true,
    model: true,
    category: true,
    seatingCapacity: true,
    transmission: true,
    pricePerDay: true,
    operationalStatus: true,
  },
} as const;

export type PaymentWithRelations = Prisma.PaymentGetPayload<{
  include: {
    booking: {
      include: {
        vehicle: typeof paymentVehicleSummary;
        customer: {
          select: { id: true; fullName: true; phoneNumber: true };
        };
      };
    };
  };
}>;

/**
 * Membuat ulang tautan bukti transfer sebelum data dikirim ke pemanggil.
 *
 * Kolom `proofImageUrl` menyimpan rujukan stabil tanpa tanda tangan, karena
 * tautan bertanda tangan akan kedaluwarsa dan tidak bisa dipakai lagi besok.
 * Tanda tangan baru dibuat di sini, sehingga setiap pembacaan menghasilkan
 * tautan yang masih berlaku.
 */
async function denganBuktiSegar<T extends { proofImageUrl?: string | null }>(
  payment: T,
): Promise<T> {
  if (!payment.proofImageUrl) return payment;
  return {
    ...payment,
    proofImageUrl: segarkanTautanPrivat(payment.proofImageUrl, 'PAYMENT_PROOF'),
  };
}

/** Versi daftar dari `denganBuktiSegar`. */
async function daftarDenganBuktiSegar<T extends { proofImageUrl?: string | null }>(
  payments: T[],
): Promise<T[]> {
  return payments.map((item) =>
    item.proofImageUrl
      ? {
          ...item,
          proofImageUrl: segarkanTautanPrivat(item.proofImageUrl, 'PAYMENT_PROOF'),
        }
      : item,
  );
}

/**
 * Menentukan tautan bukti transfer yang akan disimpan.
 *
 * Dijalankan SEBELUM transaksi database, karena menyimpan media berarti menulis
 * berkas ke disk. Kalau dikerjakan di dalam transaksi, kegagalan database akan
 * meninggalkan berkas yatim, dan transaksi akan tertahan selama penulisan disk.
 */
async function selesaikanBuktiTransfer(
  params: UploadProofParams,
  customerId: string,
  actor: PaymentActor,
): Promise<{ url: string | null; createdMediaId: string | null }> {
  const isStaff = actor.role === UserRole.SUPER_ADMIN || actor.role === UserRole.ADMIN;

  if (params.proofMediaId) {
    const media = await validasiKepemilikanMedia({
      mediaId: params.proofMediaId,
      kategoriDiizinkan: ['PAYMENT_PROOF'],
      ownerUserId: customerId,
      isStaff,
    });
    return { url: tautanStabil(media.id), createdMediaId: null };
  }

  if (!params.proofImageUrl) return { url: null, createdMediaId: null };

  const nilai = params.proofImageUrl.trim();

  if (nilai.startsWith('/api/v1/media/')) {
    const mediaId = ekstrakMediaId(nilai);
    if (!mediaId) {
      throw new AppError('PROOF_INVALID', 'Format tautan media bukti transfer tidak valid.', 400);
    }
    const media = await validasiKepemilikanMedia({
      mediaId,
      kategoriDiizinkan: ['PAYMENT_PROOF'],
      ownerUserId: customerId,
      isStaff,
    });
    return { url: tautanStabil(media.id), createdMediaId: null };
  }

  // Base64 lama: normalkan lewat sharp, simpan sebagai media, jangan ke kolom.
  if (nilai.startsWith('data:')) {
    const media = await simpanMediaDariBase64({
      base64: nilai,
      kategori: 'PAYMENT_PROOF',
      ownerUserId: customerId,
    });
    return { url: tautanStabil(media.id), createdMediaId: media.id };
  }

  throw new AppError(
    'PROOF_INVALID',
    'Bukti transfer harus diunggah sebagai berkas gambar, bukan berupa alamat luar.',
    400,
  );
}

export const paymentService = {
  /**
   * Pembuatan tagihan pembayaran baru dan injeksi QRIS dinamis mandiri (EMVCo Tag 54).
   * Idempotensi 1:1 per pesanan dijaga langsung oleh constraint `@unique` `bookingId`.
   */
  async createPayment(params: CreatePaymentParams, actor: PaymentActor) {
    try {
      return await db.$transaction(async (tx) => {
        // 1. Cari booking berdasarkan ID atau bookingCode
        const booking = await tx.booking.findFirst({
          where: {
            OR: [{ id: params.bookingId }, { bookingCode: params.bookingId }],
          },
          include: {
            payment: true,
            vehicle: paymentVehicleSummary,
            customer: {
              select: { id: true, fullName: true, phoneNumber: true },
            },
          },
        });

        if (!booking) {
          throw new AppError(
            'BOOKING_NOT_FOUND',
            `Pesanan sewa '${params.bookingId}' tidak ditemukan.`,
            404,
          );
        }

        pastikanBolehAkses(booking.customerId, actor);

        /*
         * Tagihan hanya bermakna untuk pesanan yang masih menunggu pembayaran.
         * Tanpa pemeriksaan ini, pesanan yang sudah dibatalkan atau selesai tetap
         * bisa ditagih: `quotedAmount` tidak ikut dikosongkan saat status berubah,
         * sehingga pemeriksaan tarif di bawah tetap lolos dan pelanggan menerima
         * tagihan untuk sewa yang tidak pernah terjadi.
         *
         * Dua keadaan dibedakan supaya pesannya jujur. Pesanan yang sudah final
         * tidak akan pernah bisa dibayar; pesanan yang belum dikonfirmasi hanya
         * perlu menunggu tahap sebelumnya selesai.
         */
        if (isFinalBookingStatus(booking.status)) {
          throw new AppError(
            'BOOKING_NOT_PAYABLE',
            `Pesanan ini sudah berstatus ${booking.status} dan tidak bisa ditagih lagi.`,
            409,
          );
        }

        if (booking.status !== BookingStatus.CONFIRMED) {
          throw new AppError(
            'BOOKING_NOT_QUOTED',
            'Tarif sewa belum dikonfirmasi oleh tim/admin. Pembayaran belum dapat dibuat.',
            409,
          );
        }

        /*
         * Tarif yang belum dikonfirmasi bukan permintaan yang salah bentuk,
         * melainkan permintaan yang bertabrakan dengan keadaan pesanan sekarang.
         * Karena itu 409, bukan 400: klien perlu tahu bahwa urutannya yang
         * dilanggar, bukan datanya yang tidak valid.
         */
        if (!booking.quotedAmount || Number(booking.quotedAmount) <= 0) {
          throw new AppError(
            'BOOKING_NOT_QUOTED',
            'Tarif sewa belum dikonfirmasi oleh tim/admin. Pembayaran belum dapat dibuat.',
            409,
          );
        }

        // Pastikan dokumen sewa lepas kunci sudah diverifikasi sebelum tagihan dibuat
        if (booking.rentalType === RentalType.WITHOUT_DRIVER) {
          const doc = await tx.bookingDocument.findUnique({
            where: { bookingId: booking.id },
          });
          if (doc?.status !== DocumentStatus.VERIFIED) {
            throw new AppError(
              'DOCUMENTS_NOT_VERIFIED',
              'Dokumen persyaratan lepas kunci wajib diverifikasi admin sebelum tagihan pembayaran dapat dibuat.',
              409,
            );
          }
        }

        // 1:1 Constraint: Cek apakah pembayaran sudah pernah dibuat
        if (booking.payment) {
          if (booking.payment.status === PaymentStatus.PAID) {
            throw new AppError('PAYMENT_ALREADY_SETTLED', 'Pesanan ini sudah lunas.', 400);
          }
          throw new AppError(
            'PAYMENT_ALREADY_EXISTS',
            'Tagihan pembayaran untuk pesanan ini sudah ada.',
            409,
            { paymentId: booking.payment.id, status: booking.payment.status },
          );
        }

        /* Angka yang ditagihkan adalah total yang dikunci saat admin menetapkan
           tarif (`finalAmount`), bukan subtotal katalog. Pesanan lama yang
           dikonfirmasi sebelum kolom ini ada tetap memakai `quotedAmount`. */
        const baseAmount = Number(booking.finalAmount ?? booking.quotedAmount);

        /* Nominal tagihan sama dengan tarif yang disepakati.
           Sebelumnya server menambahkan "kode unik" 1-100 ke total, sementara
           aplikasi mobile menghitung kode 3 digit sendiri dari hash id pesanan.
           Dua angka berbeda itu tidak mungkin dicocokkan dengan mutasi bank, jadi
           verifikasi kini murni manual memakai nominal dan bukti transfer.
           Kolom `uniqueCode` tetap ada (usang, selalu 0) agar data lama terbaca. */
        const uniqueCode = 0;
        const totalAmount = baseAmount;

        // 3. Setup QRIS jika metode QRIS
        let qrisPayload: string | null = null;
        let bankName = params.method === PaymentMethod.QRIS ? 'GOPAY' : null;
        if (params.method === PaymentMethod.BANK_TRANSFER) {
          bankName = 'BRI';
        }

        if (params.method === PaymentMethod.QRIS) {
          qrisPayload = generateDynamicQris(totalAmount);
        }

        // Batas waktu pembayaran 2 jam dari sekarang
        const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);

        // 4. Buat record pembayaran
        const payment = await tx.payment.create({
          data: {
            bookingId: booking.id,
            baseAmount,
            uniqueCode,
            totalAmount,
            method: params.method,
            status: PaymentStatus.UNPAID,
            qrisPayload,
            bankName,
            expiresAt,
            notes: params.notes || null,
          },
          include: {
            booking: {
              include: {
                vehicle: paymentVehicleSummary,
                customer: {
                  select: { id: true, fullName: true, phoneNumber: true },
                },
              },
            },
          },
        });

        // 5. Catat riwayat status
        await tx.bookingStatusHistory.create({
          data: {
            bookingId: booking.id,
            fromStatus: booking.status,
            toStatus: booking.status,
            actor: BookingStatusActor.SYSTEM,
            actorUserId: params.actorUserId || booking.customerId,
            note: `Tagihan pembayaran dibuat via ${params.method} sebesar Rp ${totalAmount.toLocaleString('id-ID')}.`,
          },
        });

        // 6. Catat audit log
        await tx.auditLog.create({
          data: {
            actorId: params.actorUserId || booking.customerId,
            action: 'CREATE_PAYMENT',
            entityType: 'Payment',
            entityId: payment.id,
            metadata: {
              bookingCode: booking.bookingCode,
              totalAmount,
              uniqueCode,
              method: params.method,
            },
          },
        });

        return denganBuktiSegar(payment);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await db.payment.findFirst({
          where: {
            OR: [{ bookingId: params.bookingId }, { booking: { bookingCode: params.bookingId } }],
          },
          select: { id: true, status: true },
        });
        if (existing?.status === PaymentStatus.PAID) {
          throw new AppError('PAYMENT_ALREADY_SETTLED', 'Pesanan ini sudah lunas.', 400);
        }
        throw new AppError(
          'PAYMENT_ALREADY_EXISTS',
          'Tagihan pembayaran untuk pesanan ini sudah ada.',
          409,
          existing ? { paymentId: existing.id, status: existing.status } : undefined,
        );
      }
      throw error;
    }
  },

  /**
   * Mengambil detail pembayaran berdasarkan bookingId atau bookingCode.
   */
  async getPaymentByBookingId(bookingId: string, actor: PaymentActor) {
    const payment = await db.payment.findFirst({
      where: {
        OR: [{ bookingId: bookingId }, { booking: { bookingCode: bookingId } }],
      },
      include: {
        booking: {
          include: {
            vehicle: paymentVehicleSummary,
            customer: {
              select: { id: true, fullName: true, phoneNumber: true },
            },
          },
        },
      },
    });

    if (!payment) {
      throw new AppError(
        'PAYMENT_NOT_FOUND',
        `Pembayaran untuk pesanan '${bookingId}' tidak ditemukan.`,
        404,
      );
    }

    pastikanBolehAkses(payment.booking.customerId, actor);

    return denganBuktiSegar(payment);
  },

  /**
   * Mengambil pembayaran berdasarkan payment ID.
   */
  async getPaymentById(paymentId: string, actor: PaymentActor) {
    const payment = await db.payment.findUnique({
      where: { id: paymentId },
      include: {
        booking: {
          include: {
            vehicle: paymentVehicleSummary,
            customer: {
              select: { id: true, fullName: true, phoneNumber: true },
            },
          },
        },
      },
    });

    if (!payment) {
      throw new AppError(
        'PAYMENT_NOT_FOUND',
        `Pembayaran dengan ID '${paymentId}' tidak ditemukan.`,
        404,
      );
    }

    pastikanBolehAkses(payment.booking.customerId, actor);

    return denganBuktiSegar(payment);
  },

  /**
   * Unggah bukti transfer manual pelanggan (Bank Transfer).
   * Status berpindah menjadi PENDING_VERIFICATION.
   */
  async uploadPaymentProof(paymentId: string, params: UploadProofParams, actor: PaymentActor) {
    /*
     * Kepemilikan dan status diperiksa lebih dulu, sebelum berkas apa pun
     * didekode atau ditulis ke penyimpanan. Tanpa urutan ini, pihak tak berhak
     * atau tagihan final tetap memicu decode sharp dan penulisan file ke disk.
     */
    const pemilik = await db.payment.findUnique({
      where: { id: paymentId },
      select: {
        id: true,
        bookingId: true,
        status: true,
        expiresAt: true,
        booking: { select: { id: true, customerId: true, status: true } },
      },
    });

    if (!pemilik) {
      throw new AppError('PAYMENT_NOT_FOUND', `Pembayaran '${paymentId}' tidak ditemukan.`, 404);
    }

    pastikanBolehAkses(pemilik.booking.customerId, actor);

    const allowedUploadStatuses: PaymentStatus[] = [
      PaymentStatus.UNPAID,
      PaymentStatus.FAILED,
    ];
    if (!allowedUploadStatuses.includes(pemilik.status)) {
      if (pemilik.status === PaymentStatus.PAID) {
        throw new AppError(
          'PAYMENT_ALREADY_SETTLED',
          'Pembayaran sudah lunas dan tidak perlu mengunggah bukti lagi.',
          400,
        );
      }
      throw new AppError(
        'PAYMENT_PROOF_CONFLICT',
        `Bukti transfer tidak dapat diunggah karena status pembayaran saat ini ${pemilik.status}.`,
        409,
      );
    }

    if (pemilik.expiresAt && pemilik.expiresAt.getTime() < Date.now()) {
      throw new AppError(
        'PAYMENT_EXPIRED',
        'Batas waktu pembayaran sudah lewat. Pesanan ini dibatalkan otomatis; silakan buat pesanan baru.',
        409,
      );
    }

    if (isFinalBookingStatus(pemilik.booking.status)) {
      throw new AppError(
        'BOOKING_NOT_PAYABLE',
        'Pesanan ini sudah ditutup, jadi bukti transfer tidak bisa diunggah lagi.',
        409,
      );
    }

    const { url: tautanBukti, createdMediaId } = await selesaikanBuktiTransfer(
      params,
      pemilik.booking.customerId,
      actor,
    );

    try {
      return await db.$transaction(async (tx) => {
        // Urutan lock konsisten: bookings -> payments
        await tx.$queryRaw`
          SELECT id FROM bookings WHERE id = ${pemilik.bookingId} FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE
        `;

        const payment = await tx.payment.findUnique({
          where: { id: paymentId },
          include: { booking: true },
        });

        if (!payment) {
          throw new AppError('PAYMENT_NOT_FOUND', `Pembayaran '${paymentId}' tidak ditemukan.`, 404);
        }

        pastikanBolehAkses(payment.booking.customerId, actor);

        if (!allowedUploadStatuses.includes(payment.status)) {
          if (payment.status === PaymentStatus.PAID) {
            throw new AppError(
              'PAYMENT_ALREADY_SETTLED',
              'Pembayaran sudah lunas dan tidak perlu mengunggah bukti lagi.',
              400,
            );
          }
          throw new AppError(
            'PAYMENT_PROOF_CONFLICT',
            `Bukti transfer tidak dapat diunggah karena status pembayaran saat ini ${payment.status}.`,
            409,
          );
        }

        /*
         * Batas waktu ditegakkan di sini, bukan hanya oleh penjadwal. Tanpa
         * pemeriksaan ini, bukti transfer yang diunggah setelah tenggat tetap
         * diterima selama sapuan lima menit belum berjalan.
         */
        if (payment.expiresAt && payment.expiresAt.getTime() < Date.now()) {
          throw new AppError(
            'PAYMENT_EXPIRED',
            'Batas waktu pembayaran sudah lewat. Pesanan ini dibatalkan otomatis; silakan buat pesanan baru.',
            409,
          );
        }

        /* Pesanan yang sudah ditutup tidak boleh menerima bukti baru: uangnya
           sudah masuk antrean pengembalian, bukan tagihan yang masih berjalan. */
        if (isFinalBookingStatus(payment.booking.status)) {
          throw new AppError(
            'BOOKING_NOT_PAYABLE',
            'Pesanan ini sudah ditutup, jadi bukti transfer tidak bisa diunggah lagi.',
            409,
          );
        }

        const condUpdated = await tx.payment.updateMany({
          where: {
            id: paymentId,
            status: { in: allowedUploadStatuses },
          },
          data: {
            proofImageUrl: tautanBukti ?? payment.proofImageUrl,
            senderAccount: params.senderAccount || payment.senderAccount,
            bankName: params.bankName || payment.bankName,
            status: PaymentStatus.PENDING_VERIFICATION,
            verifiedAt: null,
            verifiedBy: null,
            notes: null,
          },
        });

        if (condUpdated.count !== 1) {
          throw new AppError(
            'PAYMENT_PROOF_CONFLICT',
            'Status pembayaran berubah secara bersamaan. Muat ulang dan coba lagi.',
            409,
          );
        }

        const updated = await tx.payment.findUniqueOrThrow({
          where: { id: paymentId },
          include: {
            booking: {
              include: {
                vehicle: paymentVehicleSummary,
                customer: {
                  select: { id: true, fullName: true, phoneNumber: true },
                },
              },
            },
          },
        });

        /*
         * Tidak ada riwayat status yang ditulis di sini: status pesanan memang
         * tidak berubah saat bukti diunggah. Mencatat fromStatus == toStatus
         * membuat garis waktu pelanggan menampilkan transisi palsu. Jejaknya
         * cukup di audit log di bawah.
         */

        await tx.auditLog.create({
          data: {
            actorId: params.actorUserId || payment.booking.customerId,
            action: 'UPLOAD_PAYMENT_PROOF',
            entityType: 'Payment',
            entityId: payment.id,
            metadata: {
              bookingCode: payment.booking.bookingCode,
              /*
               * Isi berkas sengaja TIDAK dicatat di sini. Sebelumnya seluruh
               * Base64 bukti transfer disalin ke audit_logs, sehingga satu foto
               * tersimpan dua kali dan ikut terbawa di respons admin.
               *
               * Yang dicatat sekarang hanya panjang tautan media yang tersimpan,
               * sebagai penanda bahwa bukti memang terlampir.
               */
              ukuranBukti: tautanBukti ? tautanBukti.length : 0,
              bankName: params.bankName ?? null,
            },
          },
        });

        return denganBuktiSegar(updated);
      });
    } catch (error) {
      if (createdMediaId) {
        await hapusMediaJikaYatim(createdMediaId).catch(() => undefined);
      }
      throw error;
    }
  },

  /**
   * Antrean verifikasi pembayaran untuk admin portal.
   */
  async adminListPayments(params: {
    status?: PaymentStatus;
    method?: PaymentMethod;
    search?: string;
    page: number;
    limit: number;
  }) {
    const skip = (params.page - 1) * params.limit;
    const where: Prisma.PaymentWhereInput = {};

    if (params.status) {
      where.status = params.status;
    }

    if (params.method) {
      where.method = params.method;
    }

    if (params.search) {
      where.OR = [
        { booking: { bookingCode: { contains: params.search } } },
        { booking: { customer: { fullName: { contains: params.search } } } },
        { senderAccount: { contains: params.search } },
        { bankName: { contains: params.search } },
      ];
    }

    const [total, payments] = await Promise.all([
      db.payment.count({ where }),
      db.payment.findMany({
        where,
        skip,
        take: params.limit,
        orderBy: { createdAt: 'desc' },
        include: {
          booking: {
            include: {
              vehicle: {
                select: {
                  id: true,
                  name: true,
                  licensePlate: true,
                  brand: true,
                  model: true,
                },
              },
              customer: {
                select: {
                  id: true,
                  fullName: true,
                  phoneNumber: true,
                },
              },
            },
          },
        },
      }),
    ]);

    return {
      items: await daftarDenganBuktiSegar(payments),
      pagination: {
        page: params.page,
        limit: params.limit,
        total,
        totalPages: Math.ceil(total / params.limit),
      },
    };
  },

  /**
   * Verifikasi manual oleh staf/admin (Approve / Reject).
   */
  async adminVerifyPayment(paymentId: string, params: AdminVerifyParams) {
    return db.$transaction(async (tx) => {
      const paymentRef = await tx.payment.findUnique({
        where: { id: paymentId },
        select: {
          id: true,
          bookingId: true,
          booking: { select: { vehicleId: true, driverId: true } },
        },
      });
      if (!paymentRef) {
        throw new AppError(
          'PAYMENT_NOT_FOUND',
          `Pembayaran dengan ID '${paymentId}' tidak ditemukan.`,
          404,
        );
      }

      // Urutan lock konsisten: bookings -> payments -> vehicles -> drivers
      await tx.$queryRaw`
        SELECT id FROM bookings WHERE id = ${paymentRef.bookingId} FOR UPDATE
      `;
      await tx.$queryRaw`
        SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE
      `;
      if (params.cancelBooking) {
        await tx.$queryRaw`
          SELECT id FROM vehicles WHERE id = ${paymentRef.booking.vehicleId} FOR UPDATE
        `;
        if (paymentRef.booking.driverId) {
          await tx.$queryRaw`
            SELECT id FROM drivers WHERE id = ${paymentRef.booking.driverId} FOR UPDATE
          `;
        }
      }

      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        include: { booking: true },
      });

      if (!payment) {
        throw new AppError(
          'PAYMENT_NOT_FOUND',
          `Pembayaran dengan ID '${paymentId}' tidak ditemukan.`,
          404,
        );
      }

      if (payment.status === PaymentStatus.PAID) {
        throw new AppError(
          'PAYMENT_ALREADY_SETTLED',
          'Pembayaran ini sudah lunas dan terverifikasi. Status final tidak dapat diubah.',
          409,
        );
      }

      if (isFinalBookingStatus(payment.booking.status)) {
        throw new AppError(
          'BOOKING_NOT_PAYABLE',
          `Pesanan ${payment.booking.bookingCode} sudah berstatus ${payment.booking.status} dan tidak bisa menerima pembayaran.`,
          409,
        );
      }

      const verifiableStatuses: PaymentStatus[] = [
        PaymentStatus.UNPAID,
        PaymentStatus.PENDING_VERIFICATION,
      ];
      if (!verifiableStatuses.includes(payment.status)) {
        throw new AppError(
          'PAYMENT_NOT_VERIFIABLE',
          `Pembayaran berstatus ${payment.status} tidak dapat diverifikasi.`,
          409,
        );
      }

      if (params.action === 'APPROVE') {
        const now = params.acknowledgedAt ?? new Date();
        if (
          payment.status === PaymentStatus.UNPAID &&
          payment.expiresAt &&
          payment.expiresAt.getTime() < now.getTime()
        ) {
          throw new AppError(
            'PAYMENT_EXPIRED',
            'Tagihan pembayaran sudah melewati batas waktu dan tidak dapat disetujui langsung.',
            409,
          );
        }

        const acknowledgedBy =
          params.acknowledgedBy ??
          (params.verifierName
            ? `${params.verifierName} (${params.verifierUserId})`
            : params.verifierUserId);

        const condApproved = await tx.payment.updateMany({
          where: {
            id: paymentId,
            status: { in: verifiableStatuses },
          },
          data: {
            status: PaymentStatus.PAID,
            verifiedAt: now,
            verifiedBy: params.verifierUserId,
            acknowledgedAt: now,
            acknowledgedBy,
            notes: params.notes
              ? `${payment.notes ? payment.notes + ' | ' : ''}${params.notes}`
              : payment.notes,
          },
        });
        if (condApproved.count !== 1) {
          throw new AppError(
            'PAYMENT_NOT_VERIFIABLE',
            'Status pembayaran berubah secara bersamaan. Muat ulang halaman lalu coba lagi.',
            409,
          );
        }

        const updated = await tx.payment.findUniqueOrThrow({
          where: { id: paymentId },
          include: {
            booking: {
              include: {
                vehicle: paymentVehicleSummary,
                driver: {
                  select: { fullName: true, phoneNumber: true },
                },
                customer: {
                  select: { id: true, fullName: true, phoneNumber: true },
                },
              },
            },
          },
        });

        /* Status pesanan tidak berubah saat pembayaran disetujui, jadi tidak ada
           riwayat status yang ditulis. Jejak verifikasi ada di kolom payment
           (verifiedAt/verifiedBy) dan di audit log. */

        await tx.auditLog.create({
          data: {
            actorId: params.verifierUserId,
            action: 'VERIFY_PAYMENT_APPROVED',
            entityType: 'Payment',
            entityId: payment.id,
            metadata: {
              bookingCode: payment.booking.bookingCode,
              totalAmount: payment.totalAmount,
              notes: params.notes,
              acknowledgedBy,
              acknowledgedAt: now.toISOString(),
            },
          },
        });

        return { kind: 'APPROVE' as const, updated, bookingCancelled: false };
      } else {
        // REJECT
        const now = new Date();
        const condRejected = await tx.payment.updateMany({
          where: {
            id: paymentId,
            status: { in: verifiableStatuses },
          },
          data: {
            status: PaymentStatus.FAILED,
            verifiedAt: now,
            verifiedBy: params.verifierUserId,
            ...(params.cancelBooking
              ? {}
              : { expiresAt: new Date(now.getTime() + 12 * 60 * 60 * 1000) }),
            notes: params.notes
              ? `${payment.notes ? payment.notes + ' | ' : ''}DITOLAK: ${params.notes}`
              : `${payment.notes ? payment.notes + ' | ' : ''}Bukti transfer ditolak admin.`,
          },
        });
        if (condRejected.count !== 1) {
          throw new AppError(
            'PAYMENT_NOT_VERIFIABLE',
            'Status pembayaran berubah secara bersamaan. Muat ulang halaman lalu coba lagi.',
            409,
          );
        }

        const updated = await tx.payment.findUniqueOrThrow({
          where: { id: paymentId },
          include: {
            booking: {
              include: {
                vehicle: paymentVehicleSummary,
                customer: {
                  select: { id: true, fullName: true, phoneNumber: true },
                },
              },
            },
          },
        });

        /* Dua bentuk penolakan yang sengaja dipisah:
           - `cancelBooking` kosong/false: hanya bukti bayarnya yang ditolak.
             Pesanan tetap CONFIRMED supaya pelanggan bisa mengunggah ulang.
           - `cancelBooking` true: pesanan dibatalkan sekaligus, dipakai saat ada
             indikasi penipuan sehingga tidak boleh menunggu unggahan ulang. */
        let bookingCancelled = false;
        if (params.cancelBooking && !isFinalBookingStatus(payment.booking.status)) {
          const bUpdated = await tx.booking.updateMany({
            where: {
              id: payment.bookingId,
              status: payment.booking.status,
            },
            data: {
              status: BookingStatus.CANCELLED,
              documentDeadlineState: DocumentDeadlineState.NONE,
              documentDeadlineAt: null,
              adminDeadlineAt: null,
            },
          });

          if (bUpdated.count === 1) {
            bookingCancelled = true;
            await tx.bookingStatusHistory.create({
              data: {
                bookingId: payment.bookingId,
                fromStatus: payment.booking.status,
                toStatus: BookingStatus.CANCELLED,
                actor: BookingStatusActor.ADMIN,
                actorUserId: params.verifierUserId,
                note: `Pesanan dibatalkan oleh ${params.verifierName || 'Admin'} setelah bukti transfer ditolak: ${params.notes || 'Bukti transfer tidak valid'}.`,
              },
            });

            const jenis = jenisRefund(payment.status);
            if (jenis) {
              const totalDibayar = Number(payment.totalAmount);
              const terverifikasi = jenis === 'TERVERIFIKASI';
              const hitungan = terverifikasi
                ? hitungNominalRefund(totalDibayar, 'ADMIN')
                : { totalDibayar, potongan: 0, nominal: totalDibayar };

              await tx.bookingRefund.upsert({
                where: { bookingId: payment.bookingId },
                create: {
                  bookingId: payment.bookingId,
                  paymentId: payment.id,
                  totalDibayar: new Prisma.Decimal(hitungan.totalDibayar),
                  potongan: new Prisma.Decimal(hitungan.potongan),
                  nominal: new Prisma.Decimal(hitungan.nominal),
                  dibatalkanOleh: 'ADMIN',
                  alasan: `Pesanan dibatalkan setelah bukti transfer ditolak: ${params.notes || 'Bukti transfer tidak valid'}.`,
                  danaTerverifikasi: terverifikasi,
                  status: RefundStatus.MENUNGGU,
                  dicatatOleh: params.verifierUserId,
                },
                update: {
                  totalDibayar: new Prisma.Decimal(hitungan.totalDibayar),
                  potongan: new Prisma.Decimal(hitungan.potongan),
                  nominal: new Prisma.Decimal(hitungan.nominal),
                  dibatalkanOleh: 'ADMIN',
                  danaTerverifikasi: terverifikasi,
                },
              });
            }

            if (payment.booking.driverId) {
              const supirMasihDipakai = await tx.booking.count({
                where: {
                  driverId: payment.booking.driverId,
                  id: { not: payment.bookingId },
                  status: { in: BOOKING_BLOCKING_STATUSES },
                },
              });

              if (supirMasihDipakai === 0) {
                await tx.driver.updateMany({
                  where: {
                    id: payment.booking.driverId,
                    readiness: DriverReadiness.SEDANG_TUGAS,
                    isActive: true,
                  },
                  data: { readiness: DriverReadiness.SIAGA },
                });
              }
            }

            const armadaMasihDipakai = await tx.booking.count({
              where: {
                vehicleId: payment.booking.vehicleId,
                id: { not: payment.bookingId },
                status: { in: [BookingStatus.CONFIRMED, BookingStatus.IN_PROGRESS] },
              },
            });

            if (armadaMasihDipakai === 0) {
              await tx.vehicle.updateMany({
                where: {
                  id: payment.booking.vehicleId,
                  operationalStatus: OperationalStatus.BOOKED,
                },
                data: { operationalStatus: OperationalStatus.AVAILABLE },
              });
            }
          }
        }

        await tx.auditLog.create({
          data: {
            actorId: params.verifierUserId,
            action: params.cancelBooking
              ? 'VERIFY_PAYMENT_REJECTED_AND_CANCELLED'
              : 'VERIFY_PAYMENT_REJECTED',
            entityType: 'Payment',
            entityId: payment.id,
            metadata: {
              bookingCode: payment.booking.bookingCode,
              totalAmount: payment.totalAmount,
              notes: params.notes,
              cancelBooking: Boolean(params.cancelBooking),
            },
          },
        });

        return { kind: 'REJECT' as const, updated, bookingCancelled };
      }
    }).then(async (hasil) => {
      if (hasil.kind === 'APPROVE') {
        await ticketModel.ensureOpenTicketForBooking(hasil.updated.booking);
      } else if (hasil.bookingCancelled) {
        await ticketModel.closeTicketsForBooking(
          hasil.updated.bookingId,
          'Tiket bantuan pesanan ditutup otomatis karena pesanan telah dibatalkan.',
        );
      }
      return denganBuktiSegar(hasil.updated);
    });
  },
};
