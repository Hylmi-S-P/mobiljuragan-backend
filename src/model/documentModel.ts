import { db } from '../db.js';
import { DocumentDeadlineState, DocumentStatus, type Prisma } from '../generated/prisma/client.js';
import {
  parseDocumentTargets,
  serializeDocumentTargets,
  type DocumentTarget,
} from '../lib/documentTargets.js';

export const documentModel = {
  /**
   * Menemukan data dokumen berdasarkan ID booking atau kode booking.
   */
  async findByBookingIdOrCode(bookingIdOrCode: string) {
    const booking = await db.booking.findFirst({
      where: {
        OR: [{ id: bookingIdOrCode }, { bookingCode: bookingIdOrCode }],
      },
      select: {
        id: true,
        bookingCode: true,
        customerId: true,
        rentalType: true,
        status: true,
        startDateTime: true,
        documentDeadlineState: true,
        documentDeadlineAt: true,
      },
    });

    if (!booking) return null;

    const document = await db.bookingDocument.findUnique({
      where: { bookingId: booking.id },
    });

    return {
      booking,
      document,
    };
  },

  /**
   * Menyimpan atau memperbarui unggahan dokumen persyaratan sewa lepas kunci.
   */
  async upsertDocument(
    bookingId: string,
    data: {
      statementLetterUrl?: string | null;
      ktpUrl?: string | null;
      simUrl?: string | null;
    },
    client: Prisma.TransactionClient | typeof db = db,
  ) {
    const existing = await client.bookingDocument.findUnique({
      where: { bookingId },
    });

    const statementLetterUrl = data.statementLetterUrl ?? existing?.statementLetterUrl ?? null;
    const ktpUrl = data.ktpUrl ?? existing?.ktpUrl ?? null;
    const simUrl = data.simUrl ?? existing?.simUrl ?? null;

    const targetDiunggah: DocumentTarget[] = [
      ...(data.ktpUrl ? (['KTP'] as const) : []),
      ...(data.simUrl ? (['SIM'] as const) : []),
      ...(data.statementLetterUrl ? (['STATEMENT'] as const) : []),
    ];

    const targetSisa = parseDocumentTargets(existing?.rejectionTargets).filter(
      (target) => !targetDiunggah.includes(target),
    );
    const masihAdaYangBermasalah = targetSisa.length > 0;
    const semuaBerkasLengkap = Boolean(statementLetterUrl && ktpUrl && simUrl);

    // Status hanya naik ke PENDING_VERIFICATION jika ketiga berkas lengkap dan
    // seluruh berkas yang sempat ditolak sudah diperbaiki.
    const status: DocumentStatus =
      semuaBerkasLengkap && !masihAdaYangBermasalah
        ? DocumentStatus.PENDING_VERIFICATION
        : existing?.status === DocumentStatus.REJECTED
          ? DocumentStatus.REJECTED
          : DocumentStatus.PENDING_UPLOAD;

    const document = await client.bookingDocument.upsert({
      where: { bookingId },
      create: {
        bookingId,
        statementLetterUrl,
        ktpUrl,
        simUrl,
        status,
        rejectionReason: null,
      },
      update: {
        statementLetterUrl,
        ktpUrl,
        simUrl,
        status,
        rejectionReason: masihAdaYangBermasalah ? existing?.rejectionReason ?? null : null,
        rejectionTargets: serializeDocumentTargets(targetSisa),
      },
    });

    return {
      document,
      siapDiverifikasi: semuaBerkasLengkap && !masihAdaYangBermasalah,
    };
  },

  /**
   * Memastikan berkas tertentu memang milik dokumen pesanan pelanggan tersebut.
   *
   * Dipakai endpoint pengambilan berkas: tanpa pemeriksaan ini, siapa pun yang
   * menebak nama berkas bisa membaca KTP/SIM pelanggan lain.
   */
  async isFileOwnedByCustomer(key: string, customerId: string): Promise<boolean> {
    const expectedUrl = `/api/v1/documents/file/${key}`;
    const found = await db.bookingDocument.findFirst({
      where: {
        booking: { customerId },
        OR: [
          { statementLetterUrl: expectedUrl },
          { ktpUrl: expectedUrl },
          { simUrl: expectedUrl },
        ],
      },
      select: { id: true },
    });
    return Boolean(found);
  },

  /**
   * Pembaruan verifikasi oleh staf/admin (VERIFIED atau REJECTED).
   */
  async updateVerification(
    bookingId: string,
    data: {
      status: DocumentStatus;
      rejectionReason?: string | null;
      /** JSON array target penolakan; null saat dokumen disetujui. */
      rejectionTargets?: string | null;
      verifiedAt?: Date | null;
      verifiedBy?: string | null;
    },
    client: Prisma.TransactionClient | typeof db = db,
  ) {
    return client.bookingDocument.update({
      where: { bookingId },
      data: {
        status: data.status,
        rejectionReason: data.rejectionReason ?? null,
        rejectionTargets: data.rejectionTargets ?? null,
        verifiedAt: data.verifiedAt ?? new Date(),
        verifiedBy: data.verifiedBy ?? null,
      },
    });
  },

  /**
   * Mengubah keadaan tenggat unggah dokumen pada pesanan.
   */
  async updateDocumentDeadline(
    bookingId: string,
    data: {
      state: DocumentDeadlineState;
      deadlineAt?: Date | null;
      rejectedAt?: Date | null;
    },
    client: Prisma.TransactionClient | typeof db = db,
  ) {
    return client.booking.update({
      where: { id: bookingId },
      data: {
        documentDeadlineState: data.state,
        ...(data.deadlineAt !== undefined ? { documentDeadlineAt: data.deadlineAt } : {}),
        ...(data.rejectedAt !== undefined ? { documentRejectedAt: data.rejectedAt } : {}),
      },
      select: {
        id: true,
        documentDeadlineAt: true,
        documentDeadlineState: true,
        documentRejectedAt: true,
      },
    });
  },
};
