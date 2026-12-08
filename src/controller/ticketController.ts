import type { NextFunction, Request, Response } from 'express';
import { PaymentStatus, TicketCategory, TicketHandler, TicketStatus, UserRole } from '../generated/prisma/client.js';
import { susunPesanPembukaBantuan, ticketModel } from '../model/ticketModel.js';
import { bookingModel } from '../model/bookingModel.js';
import { AppError, sendSuccess } from '../lib/response.js';

/**
 * Controller customer care.
 *
 * Menangani daftar tiket, detail tiket beserta percakapan, pembaruan status,
 * dan pengiriman balasan tim. Semua kegagalan diteruskan lewat `next(error)`
 * supaya ditangani satu kali oleh errorHandler global.
 */

const STATUS_VALUES = Object.values(TicketStatus);
const CATEGORY_VALUES = Object.values(TicketCategory);

/* Batas panjang satu pesan tiket. Dipakai bersama oleh balasan admin dan pesan
   pelanggan, dan ditegakkan di server supaya tidak bisa dilewati lewat API. */
/** Status tiket yang final: tidak menerima pesan baru lagi. */
const TIKET_FINAL: TicketStatus[] = [TicketStatus.RESOLVED, TicketStatus.CLOSED];

const MAKS_PANJANG_PESAN = 500;

/* Judul dan deskripsi tiket sebelumnya tidak dibatasi sama sekali: kiriman
   sepanjang apa pun diterima, lalu memecahkan tata letak kartu tiket di
   dashboard dan daftar riwayat. Batas di klien saja tidak cukup karena API
   bisa dipanggil langsung. */
const MAKS_PANJANG_JUDUL = 100;

/** Tombol "Chat dengan CS" pada satu pesanan hanya berguna selama sewa masih
 *  relevan. Setelah tujuh hari sejak sewa berakhir, pelanggan membuat tiket
 *  bantuan biasa. */
const BATAS_HARI_BANTUAN_PESANAN = 7;

/** Deskripsi dipakai sebagai pesan pertama percakapan dengan batas lebih ringkas. */
const MAKS_PANJANG_DESKRIPSI = 1000;

function validateTicketText(title: string, description: string): void {
  if (title.length > MAKS_PANJANG_JUDUL) {
    throw new AppError(
      'TITLE_TOO_LONG',
      `Judul tiket maksimal ${MAKS_PANJANG_JUDUL} karakter. Judul Anda ${title.length} karakter.`,
      400,
    );
  }
  if (description.length > MAKS_PANJANG_DESKRIPSI) {
    throw new AppError(
      'DESCRIPTION_TOO_LONG',
      `Deskripsi tiket maksimal ${MAKS_PANJANG_DESKRIPSI} karakter. Deskripsi Anda ${description.length} karakter.`,
      400,
    );
  }
}

const CATEGORY_MAP: Record<string, TicketCategory> = {
  RESERVASI: TicketCategory.GENERAL,
  PEMBAYARAN: TicketCategory.PAYMENT_CONFIRMATION,
  KENDARAAN: TicketCategory.VEHICLE_ISSUE,
  LAYANANSOPIR: TicketCategory.COMPLAINT,
  LAYANAN_SOPIR: TicketCategory.COMPLAINT,
  LAINNYA: TicketCategory.OTHER,
  GENERAL: TicketCategory.GENERAL,
  PAYMENT_CONFIRMATION: TicketCategory.PAYMENT_CONFIRMATION,
  VEHICLE_ISSUE: TicketCategory.VEHICLE_ISSUE,
  CANCELLATION: TicketCategory.CANCELLATION,
  COMPLAINT: TicketCategory.COMPLAINT,
  OTHER: TicketCategory.OTHER,
};

function parseTicketCategory(raw?: string): TicketCategory {
  if (!raw) return TicketCategory.GENERAL;
  const normalized = raw.trim().toUpperCase();
  const mapped = CATEGORY_MAP[normalized];
  if (mapped) return mapped;
  if (CATEGORY_VALUES.includes(normalized as TicketCategory)) {
    return normalized as TicketCategory;
  }
  throw new AppError(
    'VALIDATION_ERROR',
    `Kategori tiket tidak valid (pilih: ${CATEGORY_VALUES.join(', ')}).`,
    400,
  );
}

export const ticketController = {
  async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rawStatus = (req.query.status as string | undefined)?.toUpperCase();

      if (rawStatus && !STATUS_VALUES.includes(rawStatus as TicketStatus)) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Status tiket tidak valid (pilih: ${STATUS_VALUES.join(', ')}).`,
          400,
        );
      }

      const actor = req.user!;
      /* Tiket yang sudah diambil admin hanya boleh dilihat pemiliknya dan SUPER_ADMIN.
         Admin lain tidak melihat tiket itu baik di daftar aktif maupun arsip. */
      const tickets = await ticketModel.listWithCounts({
        status: rawStatus as TicketStatus | undefined,
        visibleToAdminId: actor.role === UserRole.ADMIN ? actor.userId : undefined,
      });

      /* isMine dihitung di server: klien tidak menyimpan identitas admin, hanya
         token. Menambahkannya di sini menghindari satu permintaan tambahan pada
         setiap muat halaman, dan nilainya tidak bisa dipalsukan dari peramban. */
      const actorId = actor.userId;
      sendSuccess(
        res,
        tickets.map((t) => ({
          ...t,
          isMine: t.assignedAdminId === actorId,
        })),
      );
    } catch (error) {
      next(error);
    }
  },

  async detail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const actor = req.user!;
      const ticket = await ticketModel.findById(id);

      if (!ticket) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (
        actor.role === UserRole.ADMIN &&
        ticket.assignedAdminId &&
        ticket.assignedAdminId !== actor.userId
      ) {
        throw new AppError(
          'FORBIDDEN',
          'Tiket ini sedang ditangani oleh admin lain.',
          403,
        );
      }

      sendSuccess(res, { ...ticket, isMine: ticket.assignedAdminId === actor.userId });
    } catch (error) {
      next(error);
    }
  },

  async updateStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const actor = req.user!;
      const rawStatus = (req.body?.status as string | undefined)?.toUpperCase();

      if (!rawStatus || !STATUS_VALUES.includes(rawStatus as TicketStatus)) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Status tiket wajib diisi dan harus salah satu dari: ${STATUS_VALUES.join(', ')}.`,
          400,
        );
      }

      const existing = await ticketModel.findById(id);
      if (!existing) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (existing.assignedAdminId && existing.assignedAdminId !== actor.userId) {
        throw new AppError(
          'TICKET_ASSIGNED_TO_OTHER',
          'Tiket ini sedang dipegang admin lain.',
          409,
        );
      }

      /* Tiket yang sudah ditutup tidak boleh dibuka lagi.
       *
       * Penutupan berarti percakapan selesai: pelanggan sudah dapat jawaban, atau
       * tiket ditutup otomatis karena tidak ada balasan. Membukanya kembali akan
       * membuat antrean berisi tiket yang sebenarnya sudah beres, dan menghapus
       * arti penutupan itu sendiri.
       *
       * Pelanggan yang masih butuh bantuan setelah tiket ditutup bisa membuat
       * tiket baru — riwayatnya tetap tersimpan dan tetap bisa dibaca admin.
       *
       * RESOLVED masih boleh dibuka kembali. Status itu berarti "dijawab, menunggu
       * konfirmasi pelanggan", bukan "selesai", jadi pelanggan yang baru membalas
       * memang perlu menghidupkan percakapannya lagi. */
      if (existing.status === TicketStatus.CLOSED) {
        throw new AppError(
          'TICKET_CLOSED',
          'Tiket ini sudah ditutup dan tidak bisa dibuka kembali. Buat tiket baru kalau masih perlu bantuan.',
          409,
        );
      }

      /* Penutupan dan penyelesaian tiket bukan wewenang staf.
       *
       * Staf yang bisa menutup tiket akan menutup percakapan yang sebenarnya belum
       * selesai — pelanggan kehilangan kesempatan menjawab, dan tiket yang masih
       * hidup hilang dari antrean. Karena itu perpindahan ke RESOLVED maupun CLOSED
       * hanya dilakukan sistem: asisten AI menanyakan apakah masalahnya sudah
       * selesai, dan penjadwal menutup tiket yang tidak dijawab lagi selama 24 jam.
       *
       * Pelanggan tetap bisa menutup tiketnya sendiri lewat endpoint pelanggan. */
      if (rawStatus === TicketStatus.RESOLVED || rawStatus === TicketStatus.CLOSED) {
        throw new AppError(
          'TICKET_CLOSE_BY_SYSTEM',
          'Tiket diselesaikan atau ditutup otomatis oleh sistem setelah pelanggan menyatakan selesai atau tidak ada balasan selama 24 jam.',
          409,
        );
      }

      const updated = await ticketModel.updateStatus(id, rawStatus as TicketStatus);
      sendSuccess(res, updated);
    } catch (error) {
      next(error);
    }
  },

  async addMessage(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const body = ((req.body?.body ?? req.body?.message) as string | undefined)?.trim();
      const actor = req.user!;

      if (!body) {
        throw new AppError('VALIDATION_ERROR', 'Isi pesan wajib diisi.', 400);
      }

      if (body.length > MAKS_PANJANG_PESAN) {
        throw new AppError(
          'MESSAGE_TOO_LONG',
          `Pesan maksimal ${MAKS_PANJANG_PESAN} karakter. Pesan Anda ${body.length} karakter.`,
          400,
        );
      }

      const existing = await ticketModel.findById(id);
      if (!existing) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      /* Tiket yang sudah selesai (RESOLVED) maupun ditutup (CLOSED) tidak
       * menerima pesan baru.
       *
       * Kalau dibiarkan, pesan akan masuk ke tiket yang tidak lagi dipantau
       * siapa pun: pelanggan mengira sudah mengirim, admin tidak pernah melihat,
       * dan tiketnya tidak muncul di daftar aktif. Lebih baik ditolak terang-
       * terangan supaya pelanggan membuat tiket baru. */
      if (TIKET_FINAL.includes(existing.status)) {
        throw new AppError(
          'TICKET_CLOSED',
          'Tiket ini sudah selesai dan tidak menerima pesan baru. Buat tiket baru untuk melanjutkan.',
          409,
        );
      }

      /* Tiket yang sedang dipegang admin lain tidak boleh dijawab (termasuk oleh
       * SUPER_ADMIN yang hanya memantau lewat label "Dipegang oleh ...").
       *
       * Pemeriksaan ditaruh di backend, bukan hanya di tampilan, supaya tidak bisa
       * dilewati dengan memanggil API langsung. */
      if (
        existing.assignedAdminId &&
        existing.assignedAdminId !== actor.userId
      ) {
        throw new AppError(
          'TICKET_ASSIGNED_TO_OTHER',
          'Tiket ini sedang dipegang admin lain.',
          409,
        );
      }

      /* Jika tiket belum dipegang siapa pun, balasan pertama dari Admin/Super Admin
       * otomatis mengklaim kepemilikan tiket sekaligus mengalihkannya dari AI. */
      if (!existing.assignedAdminId) {
        const klaim = await ticketModel.assignTo(id, actor.userId);
        if (!klaim.berhasil) {
          throw new AppError(
            'TICKET_ASSIGNED_TO_OTHER',
            'Tiket ini baru saja diambil admin lain. Muat ulang daftar untuk melihat pemegang terbaru.',
            409,
          );
        }
      }

      if (existing.handledBy === TicketHandler.AI) {
        await ticketModel.handoverToHuman(id, new Date());
      }

      const message = await ticketModel.createMessage({
        ticket: { connect: { id } },
        sender: { connect: { id: actor.userId } },
        body,
        // Balasan dari portal selalu berasal dari tim, bukan pelanggan.
        isCustomer: false,
      });

      // Tiket yang baru dibalas tim berubah menjadi menunggu pelanggan.
      if (existing.status === TicketStatus.OPEN || existing.status === TicketStatus.IN_PROGRESS) {
        await ticketModel.updateStatus(id, TicketStatus.WAITING_CUSTOMER);
      }

      sendSuccess(res, message, 201);
    } catch (error) {
      next(error);
    }
  },

  /**
   * POST /api/v1/admin/tickets/:id/assign
   *
   * Mengambil tiket supaya terkunci ke admin ini.
   *
   * Kalau tiket sudah dipegang admin lain, permintaan ditolak 409 — bukan
   * ditimpa diam-diam. Admin perlu tahu bahwa ada orang lain yang sedang
   * mengerjakannya, dan kalau memang perlu, ia bisa memakai endpoint takeover.
   */
  async assign(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const actor = req.user!;

      const existing = await ticketModel.findById(id);
      if (!existing) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (existing.assignedAdminId === actor.userId) {
        /* Sudah dipegang sendiri. Dikembalikan sebagai sukses supaya tombol yang
         * ditekan dua kali tidak menghasilkan galat yang membingungkan. */
        sendSuccess(res, { assignedAdminId: actor.userId, alreadyMine: true });
        return;
      }

      if (existing.assignedAdminId) {
        throw new AppError(
          'TICKET_ASSIGNED_TO_OTHER',
          'Tiket ini sudah dipegang admin lain. Gunakan ambil alih kalau memang perlu Anda tangani.',
          409,
        );
      }

      const updated = await ticketModel.assignTo(id, actor.userId);
      sendSuccess(res, { assignedAdminId: updated.assignedAdminId, assignedAt: updated.assignedAt });
    } catch (error) {
      next(error);
    }
  },

  /**
   * POST /api/v1/admin/tickets/:id/takeover
   *
   * Mengambil alih tiket yang sedang dipegang admin lain.
   *
   * Dibedakan dari assign supaya perpindahan tangan tercatat sebagai tindakan
   * sadar. Tanpa pemisahan ini, "ambil tiket" akan diam-diam merebut pekerjaan
   * orang lain, dan catatan penjawab kehilangan maknanya.
   *
   * Hanya ADMIN (bukan STAFF) yang boleh mengambil alih, karena ini berarti
   * membatalkan pekerjaan yang sedang berjalan.
   */
  async takeover(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const actor = req.user!;

      if (actor.role !== UserRole.SUPER_ADMIN) {
        throw new AppError(
          'FORBIDDEN',
          'Hanya super admin yang boleh mengambil alih tiket milik admin lain.',
          403,
        );
      }

      const existing = await ticketModel.findById(id);
      if (!existing) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (TIKET_FINAL.includes(existing.status)) {
        throw new AppError(
          'TICKET_CLOSED',
          'Tiket ini sudah selesai, tidak ada yang perlu diambil alih.',
          409,
        );
      }

      /* Sudah dipegang sendiri: tidak ada yang berubah, tetapi tetap dilaporkan
         berhasil supaya tombol yang ditekan dua kali tidak berubah jadi galat. */
      if (existing.assignedAdminId === actor.userId) {
        sendSuccess(res, {
          assignedAdminId: existing.assignedAdminId,
          assignedAt: existing.assignedAt,
          previousAdminId: existing.assignedAdminId,
        });
        return;
      }

      /* Pengambilalihan memakai syarat "pemegangnya masih yang tadi saya lihat".
         Sebelumnya fungsi ini memakai `assignTo`, yang hanya berhasil bila tiket
         belum dipegang siapa pun — sehingga mengambil tiket milik admin lain
         tidak mengubah apa pun dan tetap dijawab 200. Staf mengira tiketnya sudah
         berpindah padahal pemegang lama masih menerima balasan pelanggan. */
      const diambil = await ticketModel.takeOver(id, actor.userId, existing.assignedAdminId);
      if (!diambil.berhasil) {
        throw new AppError(
          'TICKET_ASSIGNED_TO_OTHER',
          'Tiket ini baru saja berpindah tangan. Muat ulang untuk melihat pemegang terbaru.',
          409,
        );
      }

      /* Asisten AI dihentikan saat tiket diambil alih, dan pelanggan diberi tahu
         lewat pesan sistem supaya tidak mengira masih berbicara dengan mesin. */
      const sebelumnyaAi = existing.handledBy === TicketHandler.AI;
      if (sebelumnyaAi) {
        await ticketModel.handoverToHuman(id, new Date());
        await ticketModel.createMessage({
          ticket: { connect: { id } },
          sender: { connect: { id: actor.userId } },
          body: `Tiket telah diambil alih oleh admin ${actor.fullName}. Percakapan ini sekarang ditangani petugas.`,
          isCustomer: false,
        });
      }

      sendSuccess(res, {
        assignedAdminId: diambil.assignedAdminId,
        assignedAt: diambil.assignedAt,
        previousAdminId: existing.assignedAdminId,
        aiDihentikan: sebelumnyaAi,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * DELETE /api/v1/admin/tickets/:id/assign
   *
   * Melepas tiket supaya bisa diambil admin lain.
   *
   * Pemegang sendiri boleh melepas. Admin juga boleh melepas milik orang lain,
   * untuk keadaan darurat seperti admin yang tiba-tiba tidak masuk.
   */
  async release(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const actor = req.user!;

      const existing = await ticketModel.findById(id);
      if (!existing) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (
        existing.assignedAdminId &&
        existing.assignedAdminId !== actor.userId &&
        actor.role !== UserRole.SUPER_ADMIN
      ) {
        throw new AppError(
          'FORBIDDEN',
          'Tiket ini dipegang admin lain. Hanya super admin yang boleh melepasnya.',
          403,
        );
      }

      await ticketModel.releaseFrom(id);
      sendSuccess(res, { assignedAdminId: null });
    } catch (error) {
      next(error);
    }
  },

  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const title = ((req.body?.title ?? req.body?.subject) as string | undefined)?.trim();
      const description = ((req.body?.description ?? req.body?.message) as string | undefined)?.trim();
      const customerId = req.body?.customerId as string | undefined;
      const actor = req.user!;

      if (!title) {
        throw new AppError('VALIDATION_ERROR', 'Judul tiket wajib diisi.', 400);
      }
      if (!description) {
        throw new AppError('VALIDATION_ERROR', 'Deskripsi tiket wajib diisi.', 400);
      }
      validateTicketText(title, description);

      const category = parseTicketCategory(req.body?.category as string | undefined);
      const ticketNumber = await ticketModel.nextTicketNumber(new Date());

      const created = await ticketModel.create({
        ticketNumber,
        title,
        description,
        category,
        // Tanpa customerId, tiket dicatat atas nama staf yang membuatnya.
        customer: { connect: { id: customerId ?? actor.userId } },
      });

      sendSuccess(res, created, 201);
    } catch (error) {
      next(error);
    }
  },

  /**
   * GET /api/v1/tickets
   * Mengambil daftar tiket milik pelanggan yang sedang terautentikasi.
   */
  async listCustomerTickets(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const rawStatus = (req.query.status as string | undefined)?.toUpperCase();

      if (rawStatus && !STATUS_VALUES.includes(rawStatus as TicketStatus)) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Status tiket tidak valid (pilih: ${STATUS_VALUES.join(', ')}).`,
          400,
        );
      }

      const includeMessages =
        String(req.query.includeMessages ?? 'true').trim().toLowerCase() !== 'false';
      const rawLimit = Number(req.query.limit);
      const take =
        Number.isFinite(rawLimit) && rawLimit >= 1
          ? Math.min(Math.trunc(rawLimit), 100)
          : 50;

      const tickets = await ticketModel.listForCustomer(actor.userId, {
        status: rawStatus as TicketStatus | undefined,
        includeMessages,
        take,
      });

      sendSuccess(res, tickets);
    } catch (error) {
      next(error);
    }
  },

  /**
   * GET /api/v1/tickets/:id
   * Mengambil detail tiket milik pelanggan.
   */
  async detailCustomerTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const actor = req.user!;
      const ticket = await ticketModel.findById(id);

      if (!ticket) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (actor.role === UserRole.CUSTOMER) {
        if (ticket.customerId !== actor.userId) {
          throw new AppError('FORBIDDEN', 'Anda tidak memiliki hak akses untuk tiket ini.', 403);
        }
      } else if (
        actor.role === UserRole.ADMIN &&
        ticket.assignedAdminId &&
        ticket.assignedAdminId !== actor.userId
      ) {
        throw new AppError('FORBIDDEN', 'Tiket ini sedang ditangani oleh admin lain.', 403);
      }

      sendSuccess(res, ticket);
    } catch (error) {
      next(error);
    }
  },

  /**
   * POST /api/v1/tickets
   * Membuat tiket bantuan baru dari sisi pelanggan.
   */
  async createCustomerTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const title = ((req.body?.title ?? req.body?.subject) as string | undefined)?.trim();
      const description = ((req.body?.description ?? req.body?.message) as string | undefined)?.trim();
      const actor = req.user!;

      if (!title) {
        throw new AppError('VALIDATION_ERROR', 'Judul tiket wajib diisi.', 400);
      }
      if (!description) {
        throw new AppError('VALIDATION_ERROR', 'Deskripsi tiket wajib diisi.', 400);
      }

      validateTicketText(title, description);

      const category = parseTicketCategory(req.body?.category as string | undefined);
      const ticketNumber = await ticketModel.nextTicketNumber(new Date());

      const created = await ticketModel.create({
        ticketNumber,
        title,
        description,
        category,
        customer: { connect: { id: actor.userId } },
        handledBy: TicketHandler.AI,
        messages: {
          create: {
            sender: { connect: { id: actor.userId } },
            body: description,
            isCustomer: true,
          },
        },
      });

      sendSuccess(res, created, 201);
    } catch (error) {
      next(error);
    }
  },

  /**
   * POST /api/v1/tickets/booking/:bookingId
   *
   * Membuka percakapan bantuan untuk satu pesanan, atau mengembalikan percakapan
   * yang masih terbuka untuk pesanan itu.
   *
   * Tombol "Chat dengan CS" di aplikasi pelanggan memakai endpoint ini. Tanpa
   * aturan "satu tiket terbuka per pesanan", menekan tombol dua kali akan
   * menghasilkan dua percakapan untuk pesanan yang sama, dan staf harus membaca
   * keduanya untuk tahu apa yang sudah dijawab.
   *
   * Pesan pembuka ditulis asisten, bukan pelanggan: isinya ringkasan sewa yang
   * memang sudah diketahui sistem (unit, jadwal, titik jemput, supir, nomor
   * kantor), sehingga pelanggan tidak perlu mengetik ulang dan staf langsung
   * melihat konteksnya.
   */
  async createBookingTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { bookingId } = req.params;
      const actor = req.user!;

      const booking = await bookingModel.findCustomerDetail({
        id: bookingId,
        customerId: actor.userId,
        isStaffOrAdmin: actor.role !== UserRole.CUSTOMER,
      });

      if (!booking) {
        throw new AppError(
          'BOOKING_NOT_FOUND',
          `Pesanan dengan ID '${bookingId}' tidak ditemukan.`,
          404,
        );
      }

      if (booking.payment?.status !== PaymentStatus.PAID) {
        throw new AppError(
          'BOOKING_NOT_PAID',
          'Percakapan bantuan khusus pesanan hanya tersedia setelah pembayaran pesanan diverifikasi lunas.',
          409,
        );
      }

      /* Bantuan lewat tiket hanya berguna selama sewa masih relevan. Setelah
         tujuh hari sejak sewa berakhir, percakapan lama sudah tidak bisa
         ditindaklanjuti; pelanggan membuat tiket bantuan biasa. */
      const batasBantuan = new Date(
        booking.endDateTime.getTime() + BATAS_HARI_BANTUAN_PESANAN * 24 * 60 * 60 * 1000,
      );
      if (Date.now() > batasBantuan.getTime()) {
        throw new AppError(
          'BOOKING_HELP_EXPIRED',
          'Masa bantuan untuk pesanan ini sudah lewat tujuh hari setelah sewa selesai. Silakan buat tiket bantuan baru.',
          409,
        );
      }

      const terbuka = await ticketModel.findOpenByBooking(booking.id, booking.customerId);
      if (terbuka) {
        sendSuccess(res, { ...terbuka, dipakaiUlang: true }, 200);
        return;
      }

      const judul = `Bantuan pesanan ${booking.bookingCode}`.slice(0, MAKS_PANJANG_JUDUL);
      const pembuka = susunPesanPembukaBantuan(booking);

      const created = await ticketModel.createForBooking({
        customerId: booking.customerId,
        bookingId: booking.id,
        title: judul,
        category: TicketCategory.GENERAL,
        description: `Percakapan bantuan untuk pesanan ${booking.bookingCode}.`,
        openingMessage: pembuka,
      });

      /* Dibaca ulang lewat `findById`: pelanggan harus langsung melihat pesan
         pembuka di layar, dan respons pembuatan tiket tidak memuat percakapan. */
      const lengkap = await ticketModel.findById(created.id);
      sendSuccess(res, { ...(lengkap ?? created), dipakaiUlang: false }, 201);
    } catch (error) {
      next(error);
    }
  },

  /**
   * POST /api/v1/tickets/ai-session
   *
   * Membuat tiket dari percakapan dengan asisten AI, atau mengembalikan tiket sesi
   * yang masih berjalan.
   *
   * Satu tiket mewakili satu sesi percakapan, bukan satu pesan. Pelanggan yang
   * bertanya dua puluh kali tetap memakai tiket yang sama sampai sesi itu ditutup.
   * Tanpa aturan ini daftar Customer Care akan penuh tiket sebaris pertanyaan.
   *
   * Tiket baru selalu mulai dipegang AI (`handledBy = AI`), sehingga admin hanya
   * bisa membaca sampai asisten menyerahkannya.
   */
  async createAiSession(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const actor = req.user!;
      const judulAwal =
        ((req.body?.title as string | undefined)?.trim() || 'Percakapan dengan asisten AI').slice(
          0,
          MAKS_PANJANG_JUDUL,
        );

      // Sesi yang masih berjalan dipakai ulang, supaya tidak menumpuk tiket baru
      // setiap kali pelanggan mengirim satu pertanyaan.
      const sesiBerjalan = await ticketModel.findOpenAiSession(actor.userId);
      if (sesiBerjalan) {
        sendSuccess(res, { ...sesiBerjalan, dipakaiUlang: true }, 200);
        return;
      }

      const ticketNumber = await ticketModel.nextTicketNumber(new Date());
      const category = parseTicketCategory(req.body?.category as string | undefined);

      const created = await ticketModel.create({
        ticketNumber,
        title: judulAwal,
        description: 'Percakapan pelanggan dengan asisten AI MobilJuragan.',
        category,
        customer: { connect: { id: actor.userId } },
        handledBy: TicketHandler.AI,
      });

      sendSuccess(res, { ...created, dipakaiUlang: false }, 201);
    } catch (error) {
      next(error);
    }
  },

  /**
   * POST /api/v1/tickets/:id/messages
   * Mengirim pesan balasan pelanggan pada thread tiket.
   */
  async addCustomerMessage(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const body = ((req.body?.body ?? req.body?.message) as string | undefined)?.trim();
      const actor = req.user!;

      if (!body) {
        throw new AppError('VALIDATION_ERROR', 'Isi pesan wajib diisi.', 400);
      }

      if (body.length > MAKS_PANJANG_PESAN) {
        throw new AppError(
          'MESSAGE_TOO_LONG',
          `Pesan maksimal ${MAKS_PANJANG_PESAN} karakter. Pesan Anda ${body.length} karakter.`,
          400,
        );
      }

      const existing = await ticketModel.findById(id);
      if (!existing) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (actor.role !== UserRole.CUSTOMER || existing.customerId !== actor.userId) {
        throw new AppError('FORBIDDEN', 'Anda tidak memiliki hak akses untuk tiket ini.', 403);
      }

      /* Bug produksi: pelanggan masih bisa mengirim pesan ke tiket yang sudah
         selesai, dan tiket RESOLVED bahkan dibuka kembali menjadi IN_PROGRESS.
         Akibatnya percakapan yang sudah ditutup hidup lagi tanpa ada yang
         menanganinya.

         Aturannya sekarang dibedakan menurut siapa yang menutup:
         - Ditutup sistem karena diam 24 jam: boleh hidup lagi bila pelanggan
           menulis dalam 7 hari. Pelanggan yang baru sempat membalas setelah
           seharian tidak seharusnya kehilangan riwayat percakapannya.
         - Ditutup pelanggan sendiri: tidak dibuka lagi. Itu keputusan sadar.
         - RESOLVED (menunggu konfirmasi pelanggan): pesan pelanggan memang
           tanda percakapan berlanjut, jadi tiket kembali IN_PROGRESS. */
      const batasBukaUlang = 7 * 24 * 60 * 60 * 1000;
      const bolehBukaUlang =
        existing.status === TicketStatus.CLOSED &&
        existing.closedBySystem &&
        existing.closedAt !== null &&
        Date.now() - existing.closedAt.getTime() <= batasBukaUlang;

      if (TIKET_FINAL.includes(existing.status) && !bolehBukaUlang) {
        throw new AppError(
          'TICKET_CLOSED',
          'Tiket ini sudah selesai dan tidak menerima pesan baru. Buat tiket baru untuk melanjutkan.',
          409,
        );
      }

      if (bolehBukaUlang) {
        await ticketModel.reopenClosedBySystem(id);
      }

      const message = await ticketModel.createMessage(
        {
          ticket: { connect: { id } },
          sender: { connect: { id: actor.userId } },
          body,
          isCustomer: true,
        },
        existing.handledBy === TicketHandler.AI ? { dedupeWithinMs: 5_000 } : undefined,
      );

      // Kembalikan tiket ke proses tim jika sebelumnya menunggu pelanggan.
      if (
        existing.status === TicketStatus.WAITING_CUSTOMER ||
        existing.status === TicketStatus.RESOLVED
      ) {
        await ticketModel.updateStatus(id, TicketStatus.IN_PROGRESS);
      }

      sendSuccess(res, message, 201);
    } catch (error) {
      next(error);
    }
  },

  /**
   * Menyerahkan tiket dari asisten AI ke admin.
   *
   * Dipanggil ketika asisten memutuskan pertanyaan pelanggan butuh manusia. Setelah
   * ini admin boleh membalas. Pemanggilan berulang tidak mengubah waktu penyerahan
   * yang sudah tercatat.
   */
  async handover(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const actor = req.user!;

      const existing = await ticketModel.findById(id);
      if (!existing) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      // Pelanggan hanya boleh menyerahkan tiket miliknya; admin hanya tiket bebas atau miliknya.
      if (actor.role === UserRole.CUSTOMER) {
        if (existing.customerId !== actor.userId) {
          throw new AppError('FORBIDDEN', 'Anda tidak memiliki hak akses untuk tiket ini.', 403);
        }
      } else if (existing.assignedAdminId && existing.assignedAdminId !== actor.userId) {
        throw new AppError(
          'TICKET_ASSIGNED_TO_OTHER',
          'Tiket ini sedang dipegang admin lain.',
          409,
        );
      }

      if (TIKET_FINAL.includes(existing.status)) {
        throw new AppError(
          'TICKET_CLOSED',
          'Tiket yang sudah selesai atau ditutup tidak dapat dialihkan ke admin.',
          409,
        );
      }

      const berubah = await ticketModel.handoverToHuman(id, new Date());

      /* Pesan transisi ditulis hanya saat penyerahan benar-benar terjadi.
         Fungsinya bukan hiasan: admin yang membuka tiket perlu tahu bahwa
         percakapan sebelumnya dijawab mesin, bukan staf. Tanpa penanda ini,
         riwayat terbaca seolah staf yang menjawab dari awal. */
      if (berubah) {
        await ticketModel.createMessage({
          ticket: { connect: { id } },
          body:
            'Percakapan dialihkan dari asisten AI ke staf admin. Pesan sebelumnya dijawab otomatis oleh asisten AI.',
          isCustomer: false,
          isAi: false,
        });
      }

      sendSuccess(res, {
        ticketId: id,
        handledBy: TicketHandler.HUMAN,
        baruDiserahkan: berubah,
        handoverAt: existing.handoverAt ?? new Date(),
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * PATCH/POST /api/v1/tickets/:id/close
   * Menutup tiket bantuan secara definitif oleh pelanggan atau staf.
   */
  async closeCustomerTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const actor = req.user!;

      const existing = await ticketModel.findById(id);
      if (!existing) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      if (actor.role !== UserRole.CUSTOMER) {
        throw new AppError(
          'TICKET_CLOSE_BY_SYSTEM',
          'Tiket diselesaikan atau ditutup otomatis oleh sistem setelah pelanggan menyatakan selesai atau tidak ada balasan selama 24 jam.',
          409,
        );
      }

      if (existing.customerId !== actor.userId) {
        throw new AppError('FORBIDDEN', 'Anda tidak memiliki hak akses untuk tiket ini.', 403);
      }

      if (existing.status === TicketStatus.CLOSED) {
        sendSuccess(res, existing);
        return;
      }

      /* Pesan penutup dan perubahan status dikerjakan bersama. Dulu status
         diubah lebih dulu, lalu pesannya ditolak karena tiket sudah final —
         sehingga setiap penutupan berakhir 409 padahal tiketnya sudah tertutup. */
      const updated = await ticketModel.closeWithMessage({
        ticketId: id,
        senderId: actor.userId,
        body:
          actor.role === UserRole.CUSTOMER
            ? 'Pelanggan telah menandai kendala selesai dan menutup tiket bantuan ini.'
            : 'Staf operasional telah menutup tiket bantuan ini.',
        isCustomer: actor.role === UserRole.CUSTOMER,
      });

      if (!updated) {
        throw new AppError('TICKET_NOT_FOUND', `Tiket dengan ID '${id}' tidak ditemukan.`, 404);
      }

      sendSuccess(res, updated);
    } catch (error) {
      next(error);
    }
  },
};

