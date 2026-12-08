import crypto from 'node:crypto';
import { db } from '../db.js';
import { AppError } from './response.js';
import { bentukObjectKey, mediaStorage } from './mediaStorage.js';
import { siapkanGambar, siapkanGambarDariBase64, type GambarSiapSimpan } from './imagePipeline.js';

/**
 * Kategori media menentukan siapa yang boleh melihat dan berapa lama disimpan.
 *
 * `publik` berarti boleh dilihat siapa pun tanpa sesi, karena isinya foto armada
 * yang memang dipajang di katalog. Sisanya memuat data pribadi, sehingga hanya
 * bisa dibuka lewat tautan bertanda tangan yang berumur pendek.
 */
export const KATEGORI_MEDIA = {
  FLEET_PHOTO: { publik: true, label: 'Foto armada' },
  PAYMENT_PROOF: { publik: false, label: 'Bukti transfer' },
  KTP: { publik: false, label: 'e-KTP' },
  SIM: { publik: false, label: 'SIM A' },
  STATEMENT_LETTER: { publik: false, label: 'Surat pernyataan' },
  DRIVER_LICENSE: { publik: false, label: 'Foto SIM supir' },
} as const;

export type KategoriMedia = keyof typeof KATEGORI_MEDIA;

export function kategoriValid(nilai: string): nilai is KategoriMedia {
  return Object.prototype.hasOwnProperty.call(KATEGORI_MEDIA, nilai);
}

export function mediaPublik(kategori: string): boolean {
  return kategoriValid(kategori) ? KATEGORI_MEDIA[kategori].publik : false;
}

/** Masa berlaku tautan bertanda tangan, dalam detik. */
const TTL_DETIK = Number(process.env.MEDIA_URL_TTL_SECONDS ?? 900);
/** Kuantisasi waktu kedaluwarsa ke kelipatan 5 menit agar URL stabil untuk cache klien. */
const BUCKET_KEDALUWARSA_DETIK = 300;
const MAKS_CACHE_KATEGORI = 2000;
const cacheKategoriMedia = new Map<string, string>();

function ambilKunciTandaTangan(): string {
  const kunci = process.env.MEDIA_SIGNING_SECRET;
  if (kunci && kunci.length >= 32) return kunci;

  if (process.env.NODE_ENV === 'production') {
    throw new AppError(
      'MEDIA_SECRET_MISSING',
      'MEDIA_SIGNING_SECRET wajib diisi minimal 32 karakter untuk menandatangani tautan media.',
      500,
    );
  }

  // Nilai tetap saat pengembangan supaya tautan tidak berubah tiap restart.
  return 'mobiljuragan-media-dev-signing-secret-32';
}

function tandaTangan(mediaId: string, kedaluwarsa: number): string {
  return crypto
    .createHmac('sha256', ambilKunciTandaTangan())
    .update(`${mediaId}.${kedaluwarsa}`)
    .digest('hex');
}

/**
 * Membentuk tautan untuk satu objek media.
 *
 * Untuk kategori publik, tautannya polos. Untuk kategori pribadi, tautannya
 * membawa masa berlaku dan tanda tangan HMAC, sehingga bisa dipasang langsung
 * pada atribut `src` gambar yang tidak bisa mengirim header Authorization.
 */
export function tautanMedia(mediaId: string, kategori: string): string {
  if (mediaPublik(kategori)) {
    return `/api/v1/media/${mediaId}`;
  }

  const sekarang = Math.floor(Date.now() / 1000);
  const kedaluwarsa =
    Math.ceil(sekarang / BUCKET_KEDALUWARSA_DETIK) * BUCKET_KEDALUWARSA_DETIK + TTL_DETIK;
  const sig = tandaTangan(mediaId, kedaluwarsa);
  return `/api/v1/media/${mediaId}?exp=${kedaluwarsa}&sig=${sig}`;
}

/**
 * Tautan stabil untuk DISIMPAN di database, tanpa tanda tangan.
 *
 * Tautan bertanda tangan tidak boleh disimpan. Tanda tangannya mengikat waktu
 * kedaluwarsa, jadi tautan yang ditulis hari ini akan mati dalam hitungan menit
 * dan bukti transfer tidak bisa dibuka admin lagi besok. Yang disimpan harus
 * rujukan yang tidak pernah kedaluwarsa; tanda tangan dibuat baru setiap kali
 * data dibaca lewat `segarkanTautanMedia`.
 */
export function tautanStabil(mediaId: string): string {
  return `/api/v1/media/${mediaId}`;
}

/** Pola tautan media internal, dengan atau tanpa tanda tangan. */
const POLA_TAUTAN_MEDIA =
  /^\/api\/v1\/media\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:\?.*)?$/;

/** Mengekstrak UUID media dari tautan internal `/api/v1/media/<uuid>`. */
export function ekstrakMediaId(nilai: string): string | null {
  const cocok = POLA_TAUTAN_MEDIA.exec(nilai.trim());
  return cocok ? cocok[1] : null;
}

/**
 * Memastikan objek media ada, kategorinya sesuai, dan dimiliki pengguna yang berhak.
 */
export async function validasiKepemilikanMedia(params: {
  mediaId: string;
  kategoriDiizinkan: KategoriMedia[];
  ownerUserId: string;
  isStaff: boolean;
}) {
  const media = await db.mediaObject.findUnique({ where: { id: params.mediaId } });
  if (!media) {
    throw new AppError('MEDIA_NOT_FOUND', 'Berkas media tidak ditemukan.', 404);
  }
  if (!params.kategoriDiizinkan.includes(media.kategori as KategoriMedia)) {
    throw new AppError(
      'MEDIA_CATEGORY_MISMATCH',
      'Kategori berkas media tidak sesuai untuk aksi ini.',
      400,
    );
  }
  if (!params.isStaff && media.ownerUserId !== params.ownerUserId) {
    throw new AppError(
      'FORBIDDEN',
      'Anda tidak memiliki hak akses untuk menggunakan berkas media ini.',
      403,
    );
  }
  return media;
}

/**
 * Menghapus catatan media jika transaksi DB pemanggil gagal, dan hanya menghapus
 * blob fisik di penyimpanan bila tidak ada baris lain yang mereferensikan objectKey-nya.
 */
export async function hapusMediaJikaYatim(mediaId: string): Promise<void> {
  const media = await db.mediaObject.findUnique({
    where: { id: mediaId },
    select: { id: true, objectKey: true },
  });
  if (!media) return;

  await db.mediaObject.deleteMany({ where: { id: media.id } });
  const sisa = await db.mediaObject.count({ where: { objectKey: media.objectKey } });
  if (sisa === 0) {
    await mediaStorage.hapus(media.objectKey).catch(() => false);
  }
}

/**
 * Menyegarkan tautan bertanda tangan secara sinkron untuk field yang kategorinya
 * sudah pasti diketahui (KTP, SIM, surat pernyataan, bukti bayar, SIM supir),
 * tanpa memicu kueri `mediaObject.findUnique` per tautan.
 */
export function segarkanTautanPrivat(
  nilai: string | null | undefined,
  kategori: KategoriMedia,
): string | null {
  if (!nilai) return null;

  const cocok = POLA_TAUTAN_MEDIA.exec(nilai.trim());
  if (!cocok) return nilai;

  return tautanMedia(cocok[1], kategori);
}

/**
 * Membuat ulang tautan bertanda tangan dari tautan yang tersimpan.
 *
 * Dipakai saat menyusun respons, supaya setiap pembacaan menghasilkan tautan
 * yang masih berlaku. Nilai yang bukan tautan media internal dikembalikan apa
 * adanya, termasuk `null`.
 */
export async function segarkanTautanMedia(
  nilai: string | null | undefined,
): Promise<string | null> {
  if (!nilai) return null;

  const cocok = POLA_TAUTAN_MEDIA.exec(nilai.trim());
  if (!cocok) return nilai;

  const mediaId = cocok[1];
  const cachedKategori = cacheKategoriMedia.get(mediaId);
  if (cachedKategori) {
    return tautanMedia(mediaId, cachedKategori);
  }

  const media = await db.mediaObject.findUnique({
    where: { id: mediaId },
    select: { kategori: true },
  });

  if (!media) return nilai;

  if (cacheKategoriMedia.size >= MAKS_CACHE_KATEGORI) {
    const oldestKey = cacheKategoriMedia.keys().next().value;
    if (oldestKey !== undefined) cacheKategoriMedia.delete(oldestKey);
  }
  cacheKategoriMedia.set(mediaId, media.kategori);

  return tautanMedia(mediaId, media.kategori);
}

export interface PemeriksaanTautan {
  mediaId: string;
  exp?: number;
  sig?: string;
}

/**
 * Memeriksa apakah tautan pribadi sah dan belum kedaluwarsa.
 *
 * Mengembalikan `false` tanpa melempar galat, supaya pemanggil bisa memutuskan
 * sendiri apakah akan menjawab 403 atau mencoba jalur sesi biasa.
 */
export function tautanSah({ mediaId, exp, sig }: PemeriksaanTautan): boolean {
  if (!exp || !sig) return false;
  if (!Number.isFinite(exp)) return false;
  if (exp * 1000 < Date.now()) return false;

  const harapan = tandaTangan(mediaId, exp);

  // Perbandingan waktu tetap supaya panjang jawaban tidak membocorkan isi tanda tangan.
  const a = Buffer.from(harapan, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface SimpanMediaParams {
  file: Express.Multer.File;
  kategori: KategoriMedia;
  ownerUserId?: string | null;
}

/**
 * Menyimpan satu berkas gambar: normalisasi sharp, simpan ke penyimpanan objek,
 * lalu catat di `media_objects`.
 *
 * Berkas dengan isi identik tidak disimpan dua kali karena `sha256` unik.
 */
export async function simpanMedia(params: SimpanMediaParams) {
  const gambar = await siapkanGambar(params.file);
  return simpanGambarSiap(gambar, params.kategori, params.ownerUserId);
}

/**
 * Menyimpan gambar yang dikirim sebagai Base64 di dalam JSON.
 *
 * Endpoint lama masih menerima Base64 karena aplikasi mobile dan dashboard yang
 * sudah beredar belum diubah. Yang berubah adalah cara menyimpannya: Base64 itu
 * tidak lagi ditulis ke kolom database, melainkan dinormalkan sharp lebih dulu
 * lalu disimpan sebagai berkas media. Dengan begitu satu bukti transfer tidak
 * lagi membengkakkan baris `payments` sampai ratusan kilobita.
 */
export async function simpanMediaDariBase64(params: {
  base64: string;
  kategori: KategoriMedia;
  ownerUserId?: string | null;
}) {
  const gambar = await siapkanGambarDariBase64(params.base64);
  return simpanGambarSiap(gambar, params.kategori, params.ownerUserId);
}

/** Bagian penyimpanan yang dipakai bersama oleh jalur berkas dan jalur Base64. */
async function simpanGambarSiap(
  gambar: GambarSiapSimpan,
  kategori: KategoriMedia,
  ownerUserId?: string | null,
) {
  const blobAda = await db.mediaObject.findFirst({
    where: { sha256: gambar.sha256 },
    select: { objectKey: true },
  });
  const targetObjectKey = blobAda
    ? blobAda.objectKey
    : bentukObjectKey(gambar.sha256, gambar.ekstensi);

  if (blobAda) {
    /*
     * Blob fisik sudah tercatat. Pastikan berkasnya tetap tersedia di jalur
     * yang sama, lalu buat baris metadata terpisah untuk pemilik & kategori baru.
     */
    if (!(await mediaStorage.ada(targetObjectKey))) {
      await mediaStorage.simpan(targetObjectKey, gambar.buffer);
    }
  } else {
    await mediaStorage.simpan(targetObjectKey, gambar.buffer);
  }

  return db.mediaObject.create({
    data: {
      sha256: gambar.sha256,
      objectKey: targetObjectKey,
      mimeType: gambar.mime,
      byteSize: gambar.byte,
      width: gambar.lebar,
      height: gambar.tinggi,
      sourceType: gambar.jenisAsal,
      sourceBytes: gambar.byteAsal,
      kategori,
      ownerUserId: ownerUserId ?? null,
    },
  });
}

export async function ambilMedia(mediaId: string) {
  const media = await db.mediaObject.findUnique({ where: { id: mediaId } });
  if (!media) {
    throw new AppError('MEDIA_NOT_FOUND', 'Media tidak ditemukan.', 404);
  }
  return media;
}
