import { db } from '../db.js';
import { UserRole, type Prisma } from '../generated/prisma/client.js';
import { AppError } from '../lib/response.js';

/**
 * Lapisan model untuk tabel `users`.
 *
 * Sesuai pemisahan tanggung jawab, hanya lapisan ini yang berbicara ke database.
 * Controller memanggil fungsi di sini dan tidak pernah menyusun query sendiri.
 */

/** Kolom yang aman dikirim ke klien. `passwordHash` sengaja tidak pernah ikut. */
const PUBLIC_FIELDS = {
  id: true,
  fullName: true,
  username: true,
  phoneNumber: true,
  role: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** Peran yang dikelola lewat portal: super admin dan admin operasional, bukan pelanggan. */
const INTERNAL_ROLES: UserRole[] = [UserRole.SUPER_ADMIN, UserRole.ADMIN];

export const userModel = {
  listStaffAndAdmin() {
    return db.user.findMany({
      where: { role: { in: INTERNAL_ROLES } },
      orderBy: [{ role: 'desc' }, { fullName: 'asc' }],
      select: PUBLIC_FIELDS,
    });
  },

  findStaffOrAdminById(id: string) {
    return db.user.findFirst({
      where: { id, role: { in: INTERNAL_ROLES } },
      select: PUBLIC_FIELDS,
    });
  },

  findByUsername(username: string) {
    return db.user.findUnique({ where: { username } });
  },

  findByPhoneNumber(phoneNumber: string) {
    return db.user.findUnique({ where: { phoneNumber } });
  },

  findById(id: string) {
    return db.user.findUnique({ where: { id } });
  },

  /** Login portal hanya mencari akun internal berdasarkan username yang persis cocok. */
  findStaffOrAdminByUsername(username: string) {
    return db.user.findFirst({
      where: {
        role: { in: INTERNAL_ROLES },
        username,
      },
    });
  },

  createAuditLog(data: Prisma.AuditLogUncheckedCreateInput) {
    return db.auditLog.create({ data });
  },

  findActiveSessionUser(id: string) {
    return db.user.findUnique({
      where: { id },
      select: {
        id: true,
        fullName: true,
        username: true,
        phoneNumber: true,
        role: true,
        isActive: true,
        // Dipakai requireAuth membandingkan klaim `ver` di token.
        tokenVersion: true,
      },
    });
  },

  countActiveSuperAdmins() {
    return db.user.count({ where: { role: UserRole.SUPER_ADMIN, isActive: true } });
  },

  create(data: Prisma.UserCreateInput) {
    return db.user.create({ data, select: PUBLIC_FIELDS });
  },

  update(id: string, data: Prisma.UserUpdateInput) {
    return db.user.update({ where: { id }, data, select: PUBLIC_FIELDS });
  },

  delete(id: string) {
    return db.user.delete({ where: { id } });
  },

  /**
   * Membuat akun beserta catatan auditnya dalam satu transaksi.
   * Keduanya harus berhasil bersama, supaya tidak ada akun tanpa jejak pembuatnya.
   *
   * `entityId` dan metadata diisi dari hasil pembuatan, karena id akun baru belum ada
   * saat pemanggil menyusun permintaan.
   */
  createWithAudit(data: Prisma.UserCreateInput, audit: { actorId: string; action: string }) {
    return db.$transaction(async (tx) => {
      const created = await tx.user.create({ data, select: PUBLIC_FIELDS });

      await tx.auditLog.create({
        data: {
          actorId: audit.actorId,
          action: audit.action,
          entityType: 'User',
          entityId: created.id,
          metadata: {
            fullName: created.fullName,
            username: created.username,
            role: created.role,
          },
        },
      });

      return created;
    });
  },

  /** Memperbarui akun beserta catatan auditnya dalam satu transaksi. */
  updateWithAudit(
    id: string,
    data: Prisma.UserUpdateInput,
    audit: {
      actorId: string;
      action: string;
      entityType: string;
      entityId?: string;
      metadata?: Prisma.InputJsonValue;
    },
  ) {
    return db.$transaction(async (tx) => {
      const updated = await tx.user.update({ where: { id }, data, select: PUBLIC_FIELDS });
      await tx.auditLog.create({ data: audit });
      return updated;
    });
  },

  /**
   * Menghapus akun beserta catatan auditnya dalam satu transaksi.
   * Audit ditulis lebih dulu; actorId milik pelaku, bukan akun sasaran, sehingga
   * baris audit tetap utuh setelah akun sasaran hilang.
   */
  deleteWithAudit(
    id: string,
    audit: {
      actorId: string;
      action: string;
      entityType: string;
      entityId?: string;
      metadata?: Prisma.InputJsonValue;
    },
  ) {
    return db.$transaction(async (tx) => {
      await tx.auditLog.create({ data: audit });
      await tx.user.delete({ where: { id } });
    });
  },
  /** Hitungan relasi yang menghalangi penghapusan akun (FK memakai RESTRICT). */
  async countBlockingReferences(id: string) {
    const [bookingCount, ticketCount, messageCount, otpCount] = await Promise.all([
      db.booking.count({ where: { customerId: id } }),
      db.supportTicket.count({ where: { customerId: id } }),
      db.ticketMessage.count({ where: { senderId: id } }),
      db.otpVerification.count({ where: { userId: id } }),
    ]);

    return { bookingCount, ticketCount, messageCount, otpCount };
  },

  /**
   * Memperbarui akun staf/admin secara transaksional dengan row lock agar peran
   * CUSTOMER tidak ikut tersentuh dan super admin aktif terakhir tidak terhapus/turun.
   */
  async updateStaffOrAdminWithAudit(input: {
    id: string;
    actorUserId: string;
    fullName?: string;
    nextUsername?: string;
    role?: UserRole;
    passwordHash?: string;
    isActive?: boolean;
  }) {
    try {
      return await db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            fullName: string;
            username: string | null;
            role: UserRole;
            isActive: boolean;
          }>
        >`SELECT id, fullName, username, role, isActive FROM users WHERE id = ${input.id} AND role IN ('ADMIN', 'SUPER_ADMIN') FOR UPDATE`;

        const existing = rows[0];
        if (!existing) {
          throw new AppError(
            'USER_NOT_FOUND',
            `Akun dengan ID '${input.id}' tidak ditemukan.`,
            404,
          );
        }

        const usernameChanged = Boolean(
          input.nextUsername && input.nextUsername !== existing.username,
        );
        if (usernameChanged && input.nextUsername) {
          const duplicate = await tx.user.findUnique({
            where: { username: input.nextUsername },
            select: { id: true },
          });
          if (duplicate && duplicate.id !== existing.id) {
            throw new AppError('USERNAME_EXISTS', 'Username ini sudah dipakai akun lain.', 409);
          }
        }

        if (existing.id === input.actorUserId && input.role && input.role !== existing.role) {
          throw new AppError(
            'CANNOT_CHANGE_OWN_ROLE',
            'Peran akun yang sedang dipakai untuk masuk tidak dapat diubah sendiri.',
            409,
          );
        }

        if (existing.id === input.actorUserId && input.isActive === false) {
          throw new AppError(
            'CANNOT_DEACTIVATE_SELF',
            'Akun yang sedang dipakai untuk masuk tidak dapat dinonaktifkan.',
            409,
          );
        }

        const willStopBeingActiveSuperAdmin =
          existing.role === UserRole.SUPER_ADMIN &&
          Boolean(existing.isActive) &&
          ((input.role && input.role !== UserRole.SUPER_ADMIN) || input.isActive === false);

        if (willStopBeingActiveSuperAdmin) {
          const activeSuperAdmins = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM users WHERE role = 'SUPER_ADMIN' AND isActive = 1 FOR UPDATE
          `;
          if (activeSuperAdmins.length <= 1) {
            throw new AppError(
              'LAST_ADMIN_PROTECTED',
              'Akun super admin aktif terakhir tidak dapat diturunkan atau dinonaktifkan. Buat super admin lain lebih dulu.',
              409,
            );
          }
        }

        const updateData: Prisma.UserUpdateInput = {};
        if (input.fullName) updateData.fullName = input.fullName;
        if (usernameChanged && input.nextUsername) updateData.username = input.nextUsername;
        if (input.role) updateData.role = input.role;
        if (typeof input.isActive === 'boolean') updateData.isActive = input.isActive;
        if (input.passwordHash) updateData.passwordHash = input.passwordHash;

        const perluCabutSesi =
          Boolean(input.passwordHash) ||
          usernameChanged ||
          (Boolean(input.role) && input.role !== existing.role) ||
          input.isActive === false;

        if (perluCabutSesi) {
          updateData.tokenVersion = { increment: 1 };
        }

        const changedFields = Object.keys(updateData).filter((k) => k !== 'passwordHash');
        const updated = await tx.user.update({
          where: { id: input.id },
          data: updateData,
          select: PUBLIC_FIELDS,
        });

        await tx.auditLog.create({
          data: {
            actorId: input.actorUserId,
            action: 'UPDATE_ADMIN_ACCOUNT',
            entityType: 'User',
            entityId: input.id,
            metadata: { changes: changedFields },
          },
        });

        return updated;
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) {
        const code = (error as { code?: string }).code;
        if (code === 'P2002') {
          throw new AppError('USERNAME_EXISTS', 'Username ini sudah dipakai akun lain.', 409);
        }
        if (code === 'P2025') {
          throw new AppError(
            'USER_NOT_FOUND',
            `Akun dengan ID '${input.id}' tidak ditemukan.`,
            404,
          );
        }
      }
      throw error;
    }
  },

  /**
   * Menghapus akun staf/admin secara transaksional dengan row lock terhadap super admin aktif.
   */
  async deleteStaffOrAdminWithAudit(id: string, actorUserId: string) {
    try {
      return await db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            fullName: string;
            username: string | null;
            role: UserRole;
            isActive: boolean;
          }>
        >`SELECT id, fullName, username, role, isActive FROM users WHERE id = ${id} AND role IN ('ADMIN', 'SUPER_ADMIN') FOR UPDATE`;

        const existing = rows[0];
        if (!existing) {
          throw new AppError('USER_NOT_FOUND', `Akun dengan ID '${id}' tidak ditemukan.`, 404);
        }

        if (existing.id === actorUserId) {
          throw new AppError(
            'CANNOT_DELETE_SELF',
            'Akun yang sedang dipakai untuk masuk tidak dapat dihapus.',
            400,
          );
        }

        if (existing.role === UserRole.SUPER_ADMIN && Boolean(existing.isActive)) {
          const activeSuperAdmins = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM users WHERE role = 'SUPER_ADMIN' AND isActive = 1 FOR UPDATE
          `;
          if (activeSuperAdmins.length <= 1) {
            throw new AppError(
              'LAST_ADMIN_PROTECTED',
              'Akun super admin aktif terakhir tidak dapat dihapus. Buat super admin lain lebih dulu.',
              409,
            );
          }
        }

        const [bookingCount, ticketCount, messageCount, otpCount] = await Promise.all([
          tx.booking.count({ where: { customerId: id } }),
          tx.supportTicket.count({ where: { customerId: id } }),
          tx.ticketMessage.count({ where: { senderId: id } }),
          tx.otpVerification.count({ where: { userId: id } }),
        ]);

        if (bookingCount + ticketCount + messageCount + otpCount > 0) {
          throw new AppError(
            'USER_HAS_REFERENCES',
            `Akun tidak dapat dihapus karena masih terhubung dengan ${bookingCount} pemesanan, ${ticketCount} tiket, dan ${messageCount} pesan. Nonaktifkan akun ini sebagai gantinya.`,
            409,
          );
        }

        await tx.auditLog.create({
          data: {
            actorId: actorUserId,
            action: 'DELETE_ADMIN_ACCOUNT',
            entityType: 'User',
            entityId: id,
            metadata: {
              fullName: existing.fullName,
              username: existing.username,
              role: existing.role,
            },
          },
        });

        await tx.user.delete({ where: { id } });

        return { id, fullName: existing.fullName };
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'P2025') {
        throw new AppError('USER_NOT_FOUND', `Akun dengan ID '${id}' tidak ditemukan.`, 404);
      }
      throw error;
    }
  },
};
