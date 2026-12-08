import { TicketStatus } from '../generated/prisma/client.js';
import { db } from '../db.js';
import { withDbAdvisoryLock } from './dbLock.js';
import { logger } from '../logger.js';
import { publishTicketEvent } from './ticketEvents.js';

const AUTO_CLOSE_LOCK_NAME = 'mobiljuragan_auto_close_tickets';

function isRetryableAutoCloseError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    code?: string;
    message?: string;
    meta?: {
      driverAdapterError?: {
        cause?: { code?: number | string; originalCode?: number | string; message?: string; originalMessage?: string };
      };
    };
  };
  if (err.code === 'P2034' || err.code === 'P2002') return true;
  const cause = err.meta?.driverAdapterError?.cause;
  const driverCode = String(cause?.originalCode ?? cause?.code ?? '');
  if (driverCode === '1020' || driverCode === '1213' || driverCode === '1205') return true;
  const msg = [err.message, cause?.originalMessage, cause?.message].filter(Boolean).join(' ');
  return (
    msg.includes('Record has changed since last read') ||
    msg.includes('Deadlock found') ||
    msg.includes('Lock wait timeout')
  );
}

/**
 * Penjadwal tunggal penutupan otomatis tiket manual (`bookingId == null`) yang tidak
 * aktif selama 24 jam.
 *
 * Aturan yang ditegakkan:
 * - Hanya tiket manual (`bookingId: null`) yang belum tertutup (`OPEN`, `IN_PROGRESS`,
 *   `WAITING_CUSTOMER`, `RESOLVED`) yang diperiksa.
 * - Tiket khusus pesanan (`bookingId != null`) dikecualikan dari auto-close 24 jam
 *   selama masa sewa berjalan, dan ditutup otomatis begitu pesanan `COMPLETED` atau
 *   `CANCELLED`.
 * - Setiap penutupan otomatis selalu menyetel `status = CLOSED`,
 *   `closedBySystem = true`, dan `closedAt = sekarang`.
 */

/** Batas diam sebelum tiket ditutup, dalam milidetik (24 jam). */
export const BATAS_DIAM_MS = 24 * 60 * 60 * 1000;

/** Jeda antar siklus pemeriksaan, dalam milidetik (30 menit). */
const JEDA_SIKLUS_MS = 30 * 60 * 1000;

/** Status tiket yang masih dapat ditutup otomatis setelah diam 24 jam. */
const STATUS_AKTIF_ATAU_RESOLVED: TicketStatus[] = [
  TicketStatus.OPEN,
  TicketStatus.IN_PROGRESS,
  TicketStatus.WAITING_CUSTOMER,
  TicketStatus.RESOLVED,
];

export interface HasilPenutupan {
  diperiksa: number;
  ditutup: number;
  dilewatiKarenaPesananAktif: number;
  idYangDitutup: string[];
}

/**
 * Menutup satu putaran tiket manual (`bookingId == null`) yang sudah tidak aktif
 * selama minimal 24 jam.
 */
export async function tutupTiketKedaluwarsa(
  sekarang: Date = new Date(),
): Promise<HasilPenutupan> {
  const batas = new Date(sekarang.getTime() - BATAS_DIAM_MS);

  const kandidat = await db.supportTicket.findMany({
    where: {
      bookingId: null,
      status: { in: STATUS_AKTIF_ATAU_RESOLVED },
      lastActivityAt: { lte: batas },
    },
    select: {
      id: true,
      ticketNumber: true,
      customerId: true,
      status: true,
      lastActivityAt: true,
      messages: {
        orderBy: { sequence: 'desc' },
        take: 1,
        select: { isCustomer: true },
      },
    },
  });

  if (kandidat.length === 0) {
    return {
      diperiksa: 0,
      ditutup: 0,
      dilewatiKarenaPesananAktif: 0,
      idYangDitutup: [],
    };
  }

  const idYangDitutup: string[] = [];

  for (const tiket of kandidat) {
    const terakhirDariPelanggan = tiket.messages[0]?.isCustomer === true;
    const catatan = terakhirDariPelanggan
      ? 'Tiket ditutup otomatis karena tidak ada balasan selama 24 jam. Pesan terakhir Anda belum sempat dijawab petugas; tulis lagi di tiket ini bila masih perlu dibantu.'
      : 'Tiket ditutup otomatis karena tidak ada aktivitas selama 24 jam. Tulis lagi di tiket ini bila masih perlu dibantu.';

    try {
      let ditutup = false;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const hasil = await db.$transaction(async (tx) => {
            await tx.$queryRaw`
              SELECT id FROM support_tickets WHERE id = ${tiket.id} FOR UPDATE
            `;
            const row = await tx.supportTicket.findUnique({
              where: { id: tiket.id },
              select: { status: true, bookingId: true, lastActivityAt: true },
            });
            if (
              !row ||
              row.bookingId !== null ||
              !STATUS_AKTIF_ATAU_RESOLVED.includes(row.status) ||
              row.lastActivityAt > batas
            ) {
              return { count: 0 };
            }

            if (row.status !== TicketStatus.RESOLVED) {
              const pesanTerakhir = await tx.ticketMessage.aggregate({
                where: { ticketId: tiket.id },
                _max: { sequence: true },
              });
              const urutanBerikut = (pesanTerakhir._max.sequence ?? 0) + 1;

              await tx.ticketMessage.create({
                data: {
                  ticketId: tiket.id,
                  body: catatan,
                  isCustomer: false,
                  isAi: true,
                  sequence: urutanBerikut,
                },
              });
            }

            return tx.supportTicket.updateMany({
              where: {
                id: tiket.id,
                bookingId: null,
                status: { in: STATUS_AKTIF_ATAU_RESOLVED },
              },
              data: {
                status: TicketStatus.CLOSED,
                closedBySystem: true,
                closedAt: sekarang,
                lastActivityAt: sekarang,
              },
            });
          });
          ditutup = hasil.count > 0;
          break;
        } catch (error) {
          if (attempt < 3 && isRetryableAutoCloseError(error)) {
            const jitterMs = 40 * attempt + Math.floor(Math.random() * 40);
            await new Promise((resolve) => setTimeout(resolve, jitterMs));
            continue;
          }
          throw error;
        }
      }

      if (ditutup) {
        idYangDitutup.push(tiket.id);
        publishTicketEvent({
          jenis: 'status',
          ticketId: tiket.id,
          status: TicketStatus.CLOSED,
          versi: sekarang.toISOString(),
        });
      }
    } catch (error) {
      logger.error({ error, ticketId: tiket.id }, 'Gagal menutup otomatis tiket kedaluwarsa');
    }
  }

  return {
    diperiksa: kandidat.length,
    ditutup: idYangDitutup.length,
    dilewatiKarenaPesananAktif: 0,
    idYangDitutup,
  };
}

let penjadwal: NodeJS.Timeout | null = null;
let tundaAwal: NodeJS.Timeout | null = null;
let siklusAktif: Promise<void> | null = null;

/**
 * Menyalakan penjadwal tunggal penutupan tiket. Aman dipanggil berkali-kali:
 * kalau sudah menyala, panggilan berikutnya tidak membuat penjadwal kedua.
 */
export function mulaiPenjadwalTiket(
  intervalMs: number = JEDA_SIKLUS_MS,
): { stop: () => Promise<void> } {
  if (!penjadwal) {
    const jalankan = (): Promise<void> => {
      if (siklusAktif) return siklusAktif;
      const promise = withDbAdvisoryLock(AUTO_CLOSE_LOCK_NAME, async () => {
        const hasil = await tutupTiketKedaluwarsa();
        if (hasil.ditutup > 0) {
          logger.info(
            {
              ditutup: hasil.ditutup,
              diperiksa: hasil.diperiksa,
            },
            'Penutupan otomatis tiket selesai',
          );
        }
      })
        .then(() => undefined)
        .catch((error) => {
          logger.error({ error }, 'Penutupan otomatis tiket gagal');
        })
        .finally(() => {
          siklusAktif = null;
        });
      siklusAktif = promise;
      return promise;
    };

    tundaAwal = setTimeout(() => {
      tundaAwal = null;
      void jalankan();
    }, 15_000);
    tundaAwal.unref?.();

    penjadwal = setInterval(() => {
      void jalankan();
    }, intervalMs);
    penjadwal.unref?.();
  }

  return {
    stop: hentikanPenjadwalTiket,
  };
}

/** Mematikan penjadwal dan menunggu siklus aktif selesai jika sedang berjalan. */
export async function hentikanPenjadwalTiket(): Promise<void> {
  if (tundaAwal) {
    clearTimeout(tundaAwal);
    tundaAwal = null;
  }
  if (penjadwal) {
    clearInterval(penjadwal);
    penjadwal = null;
  }
  if (siklusAktif) {
    await siklusAktif;
  }
}
