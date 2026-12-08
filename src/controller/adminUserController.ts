import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { UserRole } from '../generated/prisma/client.js';
import { userModel } from '../model/userModel.js';
import { AppError, sendSuccess } from '../lib/response.js';
import { hashPassword } from '../lib/auth.js';
import {
  adminUsernameZodSchema,
  passwordPolicyZodSchema,
} from '../lib/passwordPolicy.js';

/**
 * Controller manajemen akun admin dan super admin.
 *
 * Membaca request, menjalankan aturan bisnis, memanggil model, lalu mengirim respons.
 * Semua kegagalan diteruskan lewat `next(error)` agar ditangani errorHandler global
 * satu kali, bukan diulang di setiap blok catch.
 */

export const createAdminSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(3, 'Nama lengkap minimal 3 karakter.')
    .max(60, 'Nama lengkap maksimal 60 karakter.'),
  username: adminUsernameZodSchema,
  role: z.enum(['ADMIN', 'SUPER_ADMIN'], {
    error: 'Hak akses harus bernilai ADMIN atau SUPER_ADMIN.',
  }),
  password: passwordPolicyZodSchema,
});

export const updateAdminSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(3, 'Nama lengkap minimal 3 karakter.')
    .max(60, 'Nama lengkap maksimal 60 karakter.')
    .optional(),
  username: adminUsernameZodSchema.optional(),
  role: z.enum(['ADMIN', 'SUPER_ADMIN']).optional(),
  password: passwordPolicyZodSchema.optional(),
  isActive: z.boolean().optional(),
});

export const adminUserController = {
  async list(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const users = await userModel.listStaffAndAdmin();
      sendSuccess(res, users);
    } catch (error) {
      next(error);
    }
  },

  async detail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const user = await userModel.findStaffOrAdminById(id);

      if (!user) {
        throw new AppError('USER_NOT_FOUND', `Akun dengan ID '${id}' tidak ditemukan.`, 404);
      }

      sendSuccess(res, user);
    } catch (error) {
      next(error);
    }
  },

  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { fullName, username: rawUsername, role, password } = req.body as {
        fullName: string;
        username: string;
        role: 'ADMIN' | 'SUPER_ADMIN';
        password: string;
      };
      const username = rawUsername.trim().toLowerCase();
      const actorUser = req.user!;

      const existing = await userModel.findByUsername(username);
      if (existing) {
        throw new AppError(
          'USERNAME_EXISTS',
          'Username ini sudah dipakai akun lain.',
          409,
        );
      }

      const passwordHash = await hashPassword(password);

      const newUser = await userModel.createWithAudit(
        {
          fullName,
          username,
          phoneNumber: null,
          role: role as UserRole,
          passwordHash,
          isActive: true,
        },
        { actorId: actorUser.userId, action: 'CREATE_ADMIN_ACCOUNT' },
      );

      sendSuccess(res, newUser, 201);
    } catch (error) {
      next(error);
    }
  },

  async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const { fullName, username: rawUsername, role, password, isActive } = req.body as {
        fullName?: string;
        username?: string;
        role?: 'ADMIN' | 'SUPER_ADMIN';
        password?: string;
        isActive?: boolean;
      };
      const actorUser = req.user!;

      const nextUsername = rawUsername ? rawUsername.trim().toLowerCase() : undefined;
      const passwordHash = password ? await hashPassword(password) : undefined;

      const updated = await userModel.updateStaffOrAdminWithAudit({
        id,
        actorUserId: actorUser.userId,
        fullName,
        nextUsername,
        role: role ? (role as UserRole) : undefined,
        passwordHash,
        isActive,
      });

      sendSuccess(res, updated);
    } catch (error) {
      next(error);
    }
  },

  /**
   * Menghapus akun admin/super admin.
   *
   * Batasan database yang menentukan penjagaan di bawah:
   * - `audit_logs.actorId` memakai ON DELETE SET NULL, jadi riwayat audit tetap utuh.
   * - `bookings.customerId`, `support_tickets.customerId`, `ticket_messages.senderId`,
   *   dan `otp_verifications.userId` memakai ON DELETE RESTRICT, sehingga MariaDB akan
   *   menolak penghapusan selama masih ada baris yang merujuk akun ini. Kondisi itu
   *   diperiksa lebih dulu supaya pengguna menerima pesan 409 yang jelas, bukan 500.
   */
  async remove(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const actorUser = req.user!;

      const removed = await userModel.deleteStaffOrAdminWithAudit(id, actorUser.userId);
      sendSuccess(res, removed);
    } catch (error) {
      next(error);
    }
  },
};
