export const WIT_TIMEZONE = 'Asia/Jayapura';
export const WIT_OFFSET_MINUTES = 540;
const WIT_OFFSET_MS = WIT_OFFSET_MINUTES * 60 * 1000;

const formatTanggalFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: WIT_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Mengembalikan tanggal kalender Merauke (WIT / UTC+9) dalam format `YYYY-MM-DD`.
 */
export function formatTanggalWit(date: Date = new Date()): string {
  return formatTanggalFormatter.format(date);
}

/**
 * Mengembalikan komponen kalender WIT (`year`, `month` 1..12, `day` 1..31).
 */
export function komponenTanggalWit(date: Date = new Date()): {
  year: number;
  month: number;
  day: number;
} {
  const shifted = new Date(date.getTime() + WIT_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/**
 * Mengembalikan instans `Date` (UTC) yang bertepatan dengan pukul 00:00:00.000 WIT
 * pada bulan yang digeser (`offsetBulan`) relatif terhadap `(year, month)` WIT.
 */
export function awalBulanWit(year: number, month: number, offsetBulan = 0): Date {
  return new Date(Date.UTC(year, month - 1 + offsetBulan, 1, 0, 0, 0, 0) - WIT_OFFSET_MS);
}

/**
 * Mengembalikan akhir hari terakhir bulan WIT tertentu (`23:59:59.999 WIT`).
 */
export function akhirBulanWit(year: number, month: number, offsetBulan = 0): Date {
  const awalBulanBerikutnya = awalBulanWit(year, month, offsetBulan + 1);
  return new Date(awalBulanBerikutnya.getTime() - 1);
}

/**
 * Normalisasi indeks (year, month 1..12) saat digeser sekian bulan ke belakang/depan.
 */
export function geserBulanKalender(year: number, month: number, deltaBulan: number): {
  year: number;
  month: number;
} {
  const d = new Date(Date.UTC(year, month - 1 + deltaBulan, 1));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
  };
}
