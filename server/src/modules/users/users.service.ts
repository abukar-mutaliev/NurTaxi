import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { Role } from '../../common/enums/role.enum';
import { S3StorageService } from '../storage/s3-storage.service';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_PRIVACY_SETTINGS,
  User,
} from './entities/user.entity';
import { ConfirmProfilePhotoDto, PresignProfilePhotoDto } from './dto/profile-photo.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import {
  assertAllowedUpload,
  PHOTO_CONTENT_TYPE_EXT,
  PHOTO_CONTENT_TYPES,
  PHOTO_MAX_BYTES,
} from '../storage/upload-constraints';

export const CURRENT_CONSENT_VERSION = '1.0';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly users: Repository<User>,
    private readonly storage: S3StorageService,
  ) {}

  findById(id: string): Promise<User | null> {
    return this.users.findOne({ where: { id } });
  }

  /** Точное совпадение телефона и роли. Без роли — клиент, иначе любой аккаунт номера. */
  async findByPhone(phone: string, role?: Role): Promise<User | null> {
    if (role) {
      return this.users.findOne({ where: { phone, role } });
    }
    const matches = await this.findAllByPhone(phone);
    return matches.find((user) => user.role === Role.Client) ?? matches[0] ?? null;
  }

  findAllByPhone(phone: string): Promise<User[]> {
    return this.users.find({ where: { phone }, order: { createdAt: 'ASC' } });
  }

  async getByIdOrThrow(id: string): Promise<User> {
    const user = await this.findById(id);
    if (!user) {
      throw new NotFoundException({ code: 'USER_NOT_FOUND', message: 'Пользователь не найден' });
    }
    return user;
  }

  /**
   * Клиент или водитель с этим телефоном. Второй роли на том же номере не мешает:
   * это отдельный пользователь (Req §8.1).
   */
  async findOrCreateAccount(
    phone: string,
    role: Role.Client | Role.Driver,
  ): Promise<{ user: User; isNew: boolean }> {
    const existing = await this.findByPhone(phone, role);
    if (existing) {
      return { user: existing, isNew: false };
    }

    try {
      const user = await this.users.save(
        this.users.create({
          phone,
          role,
          notificationSettings: DEFAULT_NOTIFICATION_SETTINGS,
          privacySettings: DEFAULT_PRIVACY_SETTINGS,
        }),
      );
      if (role === Role.Client) {
        await this.movePassengerRecordsFromDriver(user);
      }
      return { user, isNew: true };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await this.findByPhone(phone, role);
      if (!raced) throw error;
      return { user: raced, isNew: false };
    }
  }

  /**
   * Возвращает существующего клиента по телефону или создаёт нового.
   * Используется при подтверждении OTP и назначении персонала.
   */
  findOrCreateClient(phone: string): Promise<{ user: User; isNew: boolean }> {
    return this.findOrCreateAccount(phone, Role.Client);
  }

  async updateProfile(id: string, dto: UpdateProfileDto): Promise<User> {
    const user = await this.getByIdOrThrow(id);

    if (dto.name !== undefined) user.name = dto.name;
    if (dto.photoUrl !== undefined) user.photoUrl = dto.photoUrl;
    if (dto.language !== undefined) user.language = dto.language;
    if (dto.notificationSettings) {
      user.notificationSettings = { ...user.notificationSettings, ...dto.notificationSettings };
    }
    if (dto.privacySettings) {
      user.privacySettings = { ...user.privacySettings, ...dto.privacySettings };
    }

    return this.users.save(user);
  }

  async createPhotoUploadUrl(userId: string, dto: PresignProfilePhotoDto) {
    await this.getByIdOrThrow(userId);
    assertAllowedUpload(
      dto.contentType,
      dto.contentLength,
      PHOTO_CONTENT_TYPES,
      PHOTO_MAX_BYTES,
      'JPEG, PNG, WebP и HEIC',
    );

    const extension =
      this.extensionFromFileName(dto.fileName) ?? PHOTO_CONTENT_TYPE_EXT[dto.contentType] ?? 'jpg';
    const storageKey = this.storage.buildUserPhotoKey(userId, extension);

    return this.storage.createUploadUrl({
      storageKey,
      contentType: dto.contentType,
      contentLength: dto.contentLength,
    });
  }

  async confirmPhotoUpload(userId: string, dto: ConfirmProfilePhotoDto): Promise<User> {
    const user = await this.getByIdOrThrow(userId);
    const expectedPrefix = `users/${userId}/photo/`;

    if (!dto.storageKey.startsWith(expectedPrefix)) {
      throw new BadRequestException({
        code: 'INVALID_STORAGE_KEY',
        message: 'Ключ объекта не принадлежит текущему пользователю',
      });
    }

    user.photoUrl = dto.storageKey;

    return this.withResolvedPhotoUrl(await this.users.save(user));
  }

  /** В БД храним storageKey; клиенту отдаём свежий presigned download URL. */
  async withResolvedPhotoUrl(user: User, expiresInSec?: number): Promise<User> {
    if (!user.photoUrl || user.photoUrl.startsWith('http')) {
      return user;
    }

    const { downloadUrl } = await this.storage.createDownloadUrl(user.photoUrl, expiresInSec);
    return Object.assign(Object.create(Object.getPrototypeOf(user)), user, {
      photoUrl: downloadUrl,
    });
  }

  /**
   * Раньше клиент и водитель были одним пользователем. Поездки пассажира висели
   * на водителе и после разделения аккаунтов пропали бы из обоих приложений.
   */
  private async movePassengerRecordsFromDriver(client: User): Promise<void> {
    const driver = await this.findByPhone(client.phone, Role.Driver);
    if (!driver || driver.id === client.id) return;

    const fromId = driver.id;
    const toId = client.id;
    await this.users.manager.transaction(async (manager) => {
      await manager.query(
        `UPDATE "reviews" SET "author_id" = $1
         WHERE "author_id" = $2
           AND "order_id" IN (SELECT "id" FROM "orders" WHERE "client_id" = $2)`,
        [toId, fromId],
      );
      await manager.query(`UPDATE "orders" SET "client_id" = $1 WHERE "client_id" = $2`, [
        toId,
        fromId,
      ]);
      await manager.query(`UPDATE "trip_recordings" SET "client_id" = $1 WHERE "client_id" = $2`, [
        toId,
        fromId,
      ]);
      await manager.query(`UPDATE "sos_events" SET "client_id" = $1 WHERE "client_id" = $2`, [
        toId,
        fromId,
      ]);
      await manager.query(`UPDATE "saved_addresses" SET "user_id" = $1 WHERE "user_id" = $2`, [
        toId,
        fromId,
      ]);
      await manager.query(`UPDATE "emergency_contacts" SET "user_id" = $1 WHERE "user_id" = $2`, [
        toId,
        fromId,
      ]);
    });
  }

  private extensionFromFileName(fileName?: string): string | null {
    if (!fileName) return null;
    const parts = fileName.split('.');
    if (parts.length < 2) return null;
    return parts[parts.length - 1] ?? null;
  }

  async setStatus(id: string, status: User['status']): Promise<User> {
    const user = await this.getByIdOrThrow(id);
    user.status = status;
    return this.users.save(user);
  }

  async recordConsent(id: string, version: string): Promise<User> {
    const user = await this.getByIdOrThrow(id);
    user.pdnConsentAt = new Date();
    user.pdnConsentVersion = version;
    return this.users.save(user);
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    (error as QueryFailedError & { driverError?: { code?: string } }).driverError?.code === '23505'
  );
}
