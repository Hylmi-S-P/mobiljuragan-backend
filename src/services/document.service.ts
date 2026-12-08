import { documentModel } from '../model/documentModel.js';
import { DocumentDeadlineState, DocumentStatus, UserRole } from '../generated/prisma/client.js';
import { assertBookingDocumentsMutable } from '../lib/bookingStage.js';
import { tenggatSetelahDitolak } from '../lib/documentDeadline.js';
import { AppError } from '../lib/response.js';
import { documentTemplateService } from '../lib/documentTemplateService.js';
import {
  ekstrakMediaId,
  hapusMediaJikaYatim,
  segarkanTautanPrivat,
  simpanMediaDariBase64,
  tautanStabil,
  validasiKepemilikanMedia,
  type KategoriMedia,
} from '../lib/mediaService.js';
import {
  documentTargetsFromLegacyReason,
  parseDocumentTargets,
  requireDocumentTargets,
  serializeDocumentTargets,
  type DocumentTarget,
} from '../lib/documentTargets.js';

/** Identitas pemanggil yang sudah lolos `requireAuth`. */
export type DocumentActor = { userId: string; role: UserRole };

/**
 * Mengubah kolom `rejectionTargets` (JSON) menjadi array untuk klien.
 *
 * Baris lama belum punya kolom ini. Kalau kosong tetapi statusnya REJECTED,
 * target diturunkan dari teks alasan supaya aplikasi versi lama tetap menandai
 * dokumen yang benar.
 */
export function toClientDocument<
  T extends { rejectionReason?: string | null; rejectionTargets?: string | null; status?: string },
>(doc: T): Omit<T, 'rejectionTargets'> & { rejectionTargets: DocumentTarget[] } {
  const stored = parseDocumentTargets(doc.rejectionTargets);
  const targets =
    stored.length > 0 || doc.status !== 'REJECTED'
      ? stored
      : documentTargetsFromLegacyReason(doc.rejectionReason);

  return { ...doc, rejectionTargets: targets };
}

/**
 * Menentukan tautan dokumen yang akan disimpan.
 *
 * Menerima tiga bentuk: tautan media hasil pipeline sharp (`/api/v1/media/...`),
 * tautan berkas dokumen dari unggahan multipart (`/api/v1/documents/file/...`),
 * dan data URL Base64 dari aplikasi lama. Nilai kosong berarti dokumen itu
 * tidak diunggah pada permintaan ini.
 *
 * Dua jalur penyimpanan itu memang hidup berdampingan: foto armada dan bukti
 * transfer memakai tabel `media_objects`, sedangkan berkas e-KTP/SIM/surat
 * pernyataan disimpan lewat pipeline `uploads/` yang sudah berjalan. Keduanya
 * sama-sama internal dan sama-sama bisa ditandatangani ulang.
 *
 * Base64 tidak pernah ditulis ke kolom database: isinya dinormalkan sharp lebih
 * dulu, lalu disimpan sebagai berkas media. Satu foto e-KTP dari kamera HP bisa
 * mencapai 3 MB, dan menyimpannya sebagai teks Base64 membuat baris tabel
 * membengkak tiga kali lipat.
 */
const POLA_DOKUMEN_FILE_INTERNAL =
  /^\/api\/v1\/documents\/file\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.webp)$/;

async function selesaikanDokumen(
  nilai: string | null | undefined,
  kategori: KategoriMedia,
  ownerUserId: string,
  bookingId: string,
  actor: DocumentActor,
): Promise<{ url: string | null; createdMediaId: string | null }> {
  if (!nilai) return { url: null, createdMediaId: null };

  const bersih = nilai.trim();
  if (!bersih) return { url: null, createdMediaId: null };

  const isStaff = actor.role === UserRole.SUPER_ADMIN || actor.role === UserRole.ADMIN;

  if (bersih.startsWith('/api/v1/media/')) {
    const mediaId = ekstrakMediaId(bersih);
    if (!mediaId) {
      throw new AppError('DOCUMENT_INVALID', 'Format tautan media dokumen tidak valid.', 400);
    }
    const media = await validasiKepemilikanMedia({
      mediaId,
      kategoriDiizinkan: [kategori],
      ownerUserId,
      isStaff,
    });
    return { url: tautanStabil(media.id), createdMediaId: null };
  }

  /* Berkas hasil unggahan multipart. Sudah divalidasi isinya dan dinormalkan
     sharp oleh controller, jadi cukup pastikan path terikat ke booking ini. */
  if (bersih.startsWith('/api/v1/documents/file/')) {
    const cocok = POLA_DOKUMEN_FILE_INTERNAL.exec(bersih);
    if (!cocok) {
      throw new AppError('DOCUMENT_INVALID', 'Format jalur berkas dokumen tidak valid.', 400);
    }
    const [, folderId, fileName] = cocok;
    if (folderId.toLowerCase() !== bookingId.toLowerCase()) {
      throw new AppError(
        'FORBIDDEN',
        'Berkas dokumen tidak berasal dari pemesanan ini.',
        403,
      );
    }
    return { url: `/api/v1/documents/file/${folderId}/${fileName}`, createdMediaId: null };
  }

  if (bersih.startsWith('data:')) {
    const media = await simpanMediaDariBase64({ base64: bersih, kategori, ownerUserId });
    return { url: tautanStabil(media.id), createdMediaId: media.id };
  }

  throw new AppError(
    'DOCUMENT_INVALID',
    'Dokumen harus diunggah sebagai berkas gambar, bukan berupa alamat luar.',
    400,
  );
}

/**
 * Memastikan pemanggil berhak menyentuh dokumen pemesanan ini.
 *
 * Staf dan admin boleh memeriksa dokumen pelanggan karena pekerjaannya memang
 * memverifikasi. Pelanggan hanya boleh menyentuh pemesanannya sendiri; kalau
 * tidak, jawabannya 403 dan bukan 404, supaya pemilik yang sah tetap tahu
 * pemesanannya ada.
 */
function pastikanBolehAkses(customerId: string, actor: DocumentActor): void {
  const staf = actor.role === UserRole.SUPER_ADMIN || actor.role === UserRole.ADMIN;
  if (staf) return;

  if (customerId !== actor.userId) {
    throw new AppError(
      'FORBIDDEN',
      'Anda tidak memiliki hak akses untuk dokumen pemesanan ini.',
      403,
    );
  }
}

export const documentService = {
  /**
   * Keterangan dokumen aktif untuk pratinjau di aplikasi mobile.
   *
   * Dulu di sini dikirim daftar klausul sebagai teks. Itu tidak bisa
   * dipertahankan setelah dokumen menjadi berkas unggahan admin: isinya bisa
   * berupa PDF atau Word yang tidak bisa dibaca sebagai teks biasa.
   *
   * Yang dikirim sekarang adalah keterangan berkasnya, dan pelanggan mengunduh
   * berkasnya untuk membaca dan menandatangani.
   */
  async getStatementTemplateText() {
    return documentTemplateService.keteranganDokumenAktif();
  },

  /**
   * Menerjemahkan id atau kode booking menjadi rujukan kanonik.
   *
   * Klien mobile mengirim kode (mis. `MJ-W06`) sementara portal memakai id
   * database. Tanpa penyeragaman, berkas yang sama tersimpan di dua folder
   * berbeda dan URL lamanya berhenti berlaku.
   */
  async resolveBookingRef(bookingIdOrCode: string): Promise<{ id: string; bookingCode: string }> {
    const record = await documentModel.findByBookingIdOrCode(bookingIdOrCode);
    if (!record) {
      throw new AppError('BOOKING_NOT_FOUND', 'Pemesanan tidak ditemukan.', 404);
    }
    return { id: record.booking.id, bookingCode: record.booking.bookingCode };
  },

  /**
   * Memastikan pemanggil berhak dan pesanan masih boleh menerima unggahan dokumen
   * sebelum controller memproses gambar dengan sharp atau menulis ke penyimpanan.
   */
  async assertCanUploadDocuments(
    bookingIdOrCode: string,
    actor: DocumentActor,
  ): Promise<{ id: string; bookingCode: string }> {
    const record = await documentModel.findByBookingIdOrCode(bookingIdOrCode);
    if (!record) {
      throw new AppError('BOOKING_NOT_FOUND', 'Pemesanan tidak ditemukan.', 404);
    }
    pastikanBolehAkses(record.booking.customerId, actor);
    assertBookingDocumentsMutable(record.booking.status);
    return { id: record.booking.id, bookingCode: record.booking.bookingCode };
  },

  /**
   * Mengambil status dokumen pemesanan.
   */
  async getBookingDocuments(bookingIdOrCode: string, actor: DocumentActor) {
    const record = await documentModel.findByBookingIdOrCode(bookingIdOrCode);
    if (!record) {
      throw new AppError('BOOKING_NOT_FOUND', 'Pemesanan tidak ditemukan.', 404);
    }

    pastikanBolehAkses(record.booking.customerId, actor);

    /*
     * Tautan dokumen yang tersimpan adalah rujukan stabil tanpa tanda tangan.
     * Tanda tangan dibuat baru di sini supaya pratinjau di dashboard tetap bisa
     * dibuka walaupun data sudah lama tersimpan.
     */
    const dokumen = record.document
      ? toClientDocument({
          ...record.document,
          statementLetterUrl: segarkanTautanPrivat(
            record.document.statementLetterUrl,
            'STATEMENT_LETTER',
          ),
          ktpUrl: segarkanTautanPrivat(record.document.ktpUrl, 'KTP'),
          simUrl: segarkanTautanPrivat(record.document.simUrl, 'SIM'),
        })
      : {
          status: DocumentStatus.PENDING_UPLOAD,
          statementLetterUrl: null,
          ktpUrl: null,
          simUrl: null,
          rejectionReason: null,
          rejectionTargets: [] as DocumentTarget[],
          verifiedAt: null,
          verifiedBy: null,
        };

    return {
      bookingId: record.booking.id,
      bookingCode: record.booking.bookingCode,
      rentalType: record.booking.rentalType,
      isSelfDrive: record.booking.rentalType === 'WITHOUT_DRIVER',
      document: dokumen,
    };
  },

  /**
   * Mengunggah dokumen persyaratan sewa lepas kunci dari pelanggan.
   */
  async uploadBookingDocuments(
    bookingIdOrCode: string,
    data: {
      statementLetterUrl?: string | null;
      ktpUrl?: string | null;
      simUrl?: string | null;
    },
    actor: DocumentActor,
  ) {
    const record = await documentModel.findByBookingIdOrCode(bookingIdOrCode);
    if (!record) {
      throw new AppError('BOOKING_NOT_FOUND', 'Pemesanan tidak ditemukan.', 404);
    }

    /* Pesanan yang sudah berjalan/selesai tidak boleh menerima dokumen baru;
       sebelumnya aksi ini masih lolos di pesanan COMPLETED. */
    assertBookingDocumentsMutable(record.booking.status);

    pastikanBolehAkses(record.booking.customerId, actor);

    /*
     * Ketiga berkas diselesaikan satu per satu sebelum menyentuh database,
     * agar puncak memori sharp/libvips hanya sebesar satu gambar di container 512 MB.
     */
    const createdMediaIds: string[] = [];
    try {
      const statementRes = await selesaikanDokumen(
        data.statementLetterUrl,
        'STATEMENT_LETTER',
        record.booking.customerId,
        record.booking.id,
        actor,
      );
      if (statementRes.createdMediaId) createdMediaIds.push(statementRes.createdMediaId);

      const ktpRes = await selesaikanDokumen(
        data.ktpUrl,
        'KTP',
        record.booking.customerId,
        record.booking.id,
        actor,
      );
      if (ktpRes.createdMediaId) createdMediaIds.push(ktpRes.createdMediaId);

      const simRes = await selesaikanDokumen(
        data.simUrl,
        'SIM',
        record.booking.customerId,
        record.booking.id,
        actor,
      );
      if (simRes.createdMediaId) createdMediaIds.push(simRes.createdMediaId);

      const updated = await documentModel.upsertDocument(record.booking.id, {
        statementLetterUrl: statementRes.url,
        ktpUrl: ktpRes.url,
        simUrl: simRes.url,
      });

      /*
       * Jam tenggat berhenti begitu berkas masuk. Pelanggan sudah melakukan
       * bagiannya; yang tersisa adalah admin membuka berkas. Tanpa jeda ini,
       * pesanan bisa dibatalkan otomatis saat berkasnya justru sedang diantre.
       */
      if (record.booking.documentDeadlineState === DocumentDeadlineState.RUNNING) {
        await documentModel.updateDocumentDeadline(record.booking.id, {
          state: DocumentDeadlineState.PAUSED,
        });
      }

      return {
        bookingId: record.booking.id,
        bookingCode: record.booking.bookingCode,
        document: toClientDocument({
          ...updated,
          statementLetterUrl: segarkanTautanPrivat(updated.statementLetterUrl, 'STATEMENT_LETTER'),
          ktpUrl: segarkanTautanPrivat(updated.ktpUrl, 'KTP'),
          simUrl: segarkanTautanPrivat(updated.simUrl, 'SIM'),
        }),
      };
    } catch (error) {
      if (createdMediaIds.length > 0) {
        await Promise.all(
          createdMediaIds.map((mediaId) => hapusMediaJikaYatim(mediaId).catch(() => undefined)),
        );
      }
      throw error;
    }
  },

  /**
   * Verifikasi oleh admin / staf operasional.
   */
  /** Cek kepemilikan berkas untuk endpoint pengambilan file dokumen. */
  async isFileOwnedByCustomer(key: string, customerId: string): Promise<boolean> {
    return documentModel.isFileOwnedByCustomer(key, customerId);
  },

  async adminVerifyDocuments(
    bookingIdOrCode: string,
    input: {
      action: 'APPROVE' | 'REJECT';
      rejectionReason?: string;
      /** Dokumen yang ditolak; wajib berisi minimal satu saat action = REJECT. */
      targets?: unknown;
      verifierName?: string;
    },
  ) {
    const record = await documentModel.findByBookingIdOrCode(bookingIdOrCode);
    if (!record) {
      throw new AppError('BOOKING_NOT_FOUND', 'Pemesanan tidak ditemukan.', 404);
    }

    assertBookingDocumentsMutable(record.booking.status);

    if (input.action === 'APPROVE') {
      const doc = record.document;
      const isComplete = Boolean(doc?.statementLetterUrl && doc?.ktpUrl && doc?.simUrl);
      if (!isComplete) {
        throw new AppError(
          'INCOMPLETE_DOCUMENTS',
          'Semua berkas (e-KTP, SIM A, dan Surat Pernyataan) harus sudah diunggah oleh pelanggan sebelum dapat disetujui.',
          400,
        );
      }
    }

    const status = input.action === 'APPROVE' ? DocumentStatus.VERIFIED : DocumentStatus.REJECTED;

    let targets: DocumentTarget[] = [];
    if (input.action === 'REJECT') {
      try {
        targets = requireDocumentTargets(input.targets);
      } catch {
        throw new AppError(
          'INVALID_DOCUMENT_TARGET',
          'Dokumen yang ditolak harus dipilih dari e-KTP, SIM A, atau Surat Pernyataan.',
          400,
        );
      }

      /* Penolakan tanpa target membuat pelanggan menebak dokumen mana yang harus
         difoto ulang, dan dulu berakhir dengan semua baris ditandai merah. */
      if (targets.length === 0) {
        throw new AppError(
          'REJECTION_TARGET_REQUIRED',
          'Pilih minimal satu dokumen yang bermasalah sebelum menolak.',
          400,
        );
      }
    }

    const updated = await documentModel.updateVerification(record.booking.id, {
      status,
      rejectionReason:
        input.action === 'REJECT'
          ? input.rejectionReason ?? 'Dokumen belum memenuhi syarat.'
          : null,
      rejectionTargets: serializeDocumentTargets(targets),
      verifiedAt: new Date(),
      verifiedBy: input.verifierName ?? 'Admin MobilJuragan',
    });

    /*
     * Tenggat ikut bergerak bersama keputusan admin.
     *
     * Disetujui: tidak ada lagi yang perlu dikejar, tenggat dimatikan.
     * Ditolak: pelanggan butuh waktu memperbaiki berkas, jadi jamnya dinyalakan
     * kembali dengan jendela baru 12 jam (tetap dibatasi 12 jam sebelum sewa mulai).
     */
    if (input.action === 'APPROVE') {
      await documentModel.updateDocumentDeadline(record.booking.id, {
        state: DocumentDeadlineState.NONE,
        deadlineAt: null,
      });
    } else {
      const sekarang = new Date();
      await documentModel.updateDocumentDeadline(record.booking.id, {
        state: DocumentDeadlineState.RUNNING,
        deadlineAt: tenggatSetelahDitolak(sekarang, record.booking.startDateTime),
        rejectedAt: sekarang,
      });
    }

    return {
      bookingId: record.booking.id,
      bookingCode: record.booking.bookingCode,
      document: toClientDocument({
        ...updated,
        statementLetterUrl: segarkanTautanPrivat(updated.statementLetterUrl, 'STATEMENT_LETTER'),
        ktpUrl: segarkanTautanPrivat(updated.ktpUrl, 'KTP'),
        simUrl: segarkanTautanPrivat(updated.simUrl, 'SIM'),
      }),
    };
  },
};
