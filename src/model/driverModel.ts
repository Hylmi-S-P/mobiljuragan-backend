import { db } from '../db.js';
import {
  BookingStatus,
  DriverLicenseType,
  DriverReadiness,
  type DriverRoute,
  type Prisma,
} from '../generated/prisma/client.js';
import { AppError } from '../lib/response.js';

/**
 * Lapisan model untuk tabel `drivers`.
 *
 * Sesuai pemisahan tanggung jawab, hanya lapisan ini yang berbicara ke database.
 * Controller memanggil fungsi di sini dan tidak pernah menyusun query sendiri.
 *
 * Aturan bisnis modul supir (kesiapan SIAGA, LIBUR, SEDANG_TUGAS, penugasan ke
 * booking, dan penonaktifan) tetap dijaga di controller, karena aturan itu
 * keputusan alur, bukan bentuk query.
 */

/** Status booking yang membuat supir terkunci dan tidak boleh ditugaskan ganda maupun direset oleh sapuan cron. */
const ACTIVE_BOOKING_STATUSES = [
  BookingStatus.CREATED,
  BookingStatus.PENDING_CONFIRMATION,
  BookingStatus.CONFIRMED,
  BookingStatus.IN_PROGRESS,
];

/** Bentuk include yang dipakai hampir semua endpoint: penugasan aktif terdekat. */
const driverInclude = {
  bookings: {
    where: { status: { in: ACTIVE_BOOKING_STATUSES } },
    orderBy: { startDateTime: 'asc' as const },
    take: 1,
    select: {
      id: true,
      bookingCode: true,
      status: true,
      startDateTime: true,
      endDateTime: true,
      vehicle: { select: { name: true, licensePlate: true } },
    },
  },
};

/**
 * Bentuk baris supir beserta penugasan aktifnya, diturunkan langsung dari `driverInclude`.
 * Dipakai controller untuk membentuk respons tanpa menebak bentuk datanya.
 */
export type DriverWithAssignment = Prisma.DriverGetPayload<{ include: typeof driverInclude }>;

export const driverModel = {
  /** Daftar roster supir. `where` disusun controller karena bergantung filter query. */
  findMany(where: Prisma.DriverWhereInput) {
    return db.driver.findMany({
      where,
      orderBy: [{ readiness: 'asc' }, { fullName: 'asc' }],
      include: driverInclude,
    });
  },

  findByIdOrExternalId(id: string) {
    return db.driver.findFirst({
      where: { OR: [{ id }, { externalId: id }] },
      include: driverInclude,
    });
  },

  /** Dipakai pemeriksaan duplikat: supir aktif dengan nama atau nomor kontak yang sama. */
  findActiveByName(fullName: string, exceptDriverId?: string) {
    return db.driver.findFirst({
      where: {
        isActive: true,
        fullName: { equals: fullName },
        ...(exceptDriverId ? { id: { not: exceptDriverId } } : {}),
      },
      select: { id: true, fullName: true },
    });
  },

  findActiveByPhoneNumber(phoneNumber: string, exceptDriverId?: string) {
    return db.driver.findFirst({
      where: {
        isActive: true,
        phoneNumber,
        ...(exceptDriverId ? { id: { not: exceptDriverId } } : {}),
      },
      select: { id: true, fullName: true },
    });
  },

  /** Supir tanpa relasi, dipakai untuk pemeriksaan status sebelum diubah. */
  findPlainByIdOrExternalId(id: string) {
    return db.driver.findFirst({ where: { OR: [{ id }, { externalId: id }] } });
  },

  existsByExternalId(externalId: string) {
    return db.driver.findUnique({ where: { externalId }, select: { id: true } });
  },

  /**
   * Penulisan supir selalu dibungkus transaksi bersama audit log, supaya jejak
   * audit dan perubahan roster tidak pernah terpisah.
   */
  createWithAudit(input: {
    externalId: string;
    fullName: string;
    phoneNumber: string | null;
    licenseNumber: string | null;
    licenseType: DriverLicenseType | null;
    licensePhotoUrl: string | null;
    routeScope: DriverRoute;
    actorId: string;
  }) {
    return db.$transaction(async (tx) => {
      const driver = await tx.driver.create({
        data: {
          externalId: input.externalId,
          fullName: input.fullName,
          phoneNumber: input.phoneNumber,
          licenseNumber: input.licenseNumber,
          licenseType: input.licenseType,
          licensePhotoUrl: input.licensePhotoUrl,
          routeScope: input.routeScope,
          readiness: DriverReadiness.SIAGA,
          isActive: true,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: input.actorId,
          action: 'CREATE_DRIVER',
          entityType: 'Driver',
          entityId: driver.id,
          metadata: {
            externalId: driver.externalId,
            fullName: driver.fullName,
            routeScope: driver.routeScope,
            readiness: driver.readiness,
          },
        },
      });

      return driver;
    });
  },

  updateWithAudit(
    id: string,
    data: {
      fullName?: string;
      phoneNumber?: string | null;
      licenseNumber?: string | null;
      licenseType?: DriverLicenseType | null;
      licensePhotoUrl?: string | null;
      routeScope?: DriverRoute;
    },
    changes: Record<string, string | null>,
    actorId: string,
  ) {
    return db.$transaction(async (tx) => {
      const record = await tx.driver.update({
        where: { id },
        data: {
          ...(data.fullName !== undefined ? { fullName: data.fullName } : {}),
          ...(data.phoneNumber !== undefined ? { phoneNumber: data.phoneNumber } : {}),
          ...(data.licenseNumber !== undefined ? { licenseNumber: data.licenseNumber } : {}),
          ...(data.licenseType !== undefined ? { licenseType: data.licenseType } : {}),
          ...(data.licensePhotoUrl !== undefined
            ? { licensePhotoUrl: data.licensePhotoUrl }
            : {}),
          ...(data.routeScope !== undefined ? { routeScope: data.routeScope } : {}),
        },
      });

      await tx.auditLog.create({
        data: {
          actorId,
          action: 'UPDATE_DRIVER',
          entityType: 'Driver',
          entityId: record.id,
          metadata: {
            externalId: record.externalId,
            changes,
          },
        },
      });

      return record;
    });
  },

  updateReadinessWithAudit(input: {
    id: string;
    toReadiness: DriverReadiness;
    note: string | null;
    actorId: string;
  }) {
    return db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM drivers WHERE id = ${input.id} FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new AppError('DRIVER_NOT_FOUND', `Supir tidak ditemukan di roster.`, 404);
      }

      const driver = await tx.driver.findUnique({ where: { id: input.id } });
      if (!driver) {
        throw new AppError('DRIVER_NOT_FOUND', `Supir tidak ditemukan di roster.`, 404);
      }
      if (!driver.isActive) {
        throw new AppError('DRIVER_INACTIVE', `Supir '${driver.fullName}' sudah nonaktif.`, 409);
      }

      const activeCount = await tx.booking.count({
        where: {
          driverId: driver.id,
          status: { in: ACTIVE_BOOKING_STATUSES },
        },
      });
      if (activeCount > 0 || driver.readiness === DriverReadiness.SEDANG_TUGAS) {
        throw new AppError(
          'DRIVER_ON_DUTY',
          `Supir '${driver.fullName}' sedang bertugas, jadi kesiapannya belum bisa diubah.`,
          409,
        );
      }

      if (driver.readiness === input.toReadiness) {
        return { record: driver, unchanged: true as const };
      }

      const record = await tx.driver.update({
        where: { id: input.id },
        data: { readiness: input.toReadiness },
      });

      await tx.auditLog.create({
        data: {
          actorId: input.actorId,
          action: 'UPDATE_DRIVER_READINESS',
          entityType: 'Driver',
          entityId: record.id,
          metadata: {
            externalId: record.externalId,
            fromReadiness: driver.readiness,
            toReadiness: input.toReadiness,
            note: input.note,
          },
        },
      });

      return { record, unchanged: false as const };
    });
  },

  deactivateWithAudit(id: string, actorId: string) {
    return db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM drivers WHERE id = ${id} FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new AppError('DRIVER_NOT_FOUND', `Supir tidak ditemukan di roster.`, 404);
      }

      const driver = await tx.driver.findUnique({ where: { id } });
      if (!driver) {
        throw new AppError('DRIVER_NOT_FOUND', `Supir tidak ditemukan di roster.`, 404);
      }
      if (!driver.isActive) {
        throw new AppError(
          'DRIVER_INACTIVE',
          `Supir '${driver.fullName}' sudah nonaktif sebelumnya.`,
          409,
        );
      }

      const pesananBelumSelesai = await tx.booking.count({
        where: {
          driverId: driver.id,
          status: {
            notIn: [BookingStatus.COMPLETED, BookingStatus.CANCELLED, BookingStatus.REJECTED],
          },
        },
      });
      if (pesananBelumSelesai > 0) {
        throw new AppError(
          'DRIVER_ASSIGNED',
          `Supir '${driver.fullName}' masih terikat ${pesananBelumSelesai} pesanan yang belum selesai, jadi belum bisa dinonaktifkan.`,
          409,
        );
      }

      const record = await tx.driver.update({
        where: { id },
        data: { isActive: false, readiness: DriverReadiness.LIBUR },
      });

      await tx.auditLog.create({
        data: {
          actorId,
          action: 'DEACTIVATE_DRIVER',
          entityType: 'Driver',
          entityId: record.id,
          metadata: {
            externalId: record.externalId,
            fullName: record.fullName,
          },
        },
      });

      return record;
    });
  },

  /**
   * Pengikat supir bukan hanya booking yang sudah dikonfirmasi, tetapi juga yang masih
   * menunggu konfirmasi, karena penugasan itu sudah direncanakan.
   */
  countUnfinishedBookings(driverId: string) {
    return db.booking.count({
      where: {
        driverId,
        status: {
          notIn: [BookingStatus.COMPLETED, BookingStatus.CANCELLED, BookingStatus.REJECTED],
        },
      },
    });
  },

  /**
   * Melepas supir yang tertahan SEDANG_TUGAS tanpa pesanan aktif.
   *
   * Seperti armada BOOKED, status ini dinaikkan dan diturunkan di beberapa jalur
   * terpisah. Jalur yang terlewat membuat supir tidak pernah kembali ke daftar
   * siaga — dan sekali SEDANG_TUGAS, admin pun tidak bisa mengubahnya sendiri
   * karena controller menolak dengan DRIVER_ON_DUTY. Sapuan ini membandingkan
   * status dengan penugasan yang benar-benar ada.
   *
   * Supir yang ditandai LIBUR tidak disentuh: itu pilihan admin, bukan sisa proses.
   */
  async releaseOrphanedBusyDrivers(): Promise<number> {
    const hasil = await db.driver.updateMany({
      where: {
        readiness: DriverReadiness.SEDANG_TUGAS,
        isActive: true,
        bookings: { none: { status: { in: ACTIVE_BOOKING_STATUSES } } },
      },
      data: { readiness: DriverReadiness.SIAGA },
    });

    return hasil.count;
  },
};
