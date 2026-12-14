import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Role } from '../../common/enums/role.enum';
import { UserStatus } from '../../common/enums/user-status.enum';
import { DocumentStatus } from '../../common/enums/document-status.enum';
import {
  DocumentType,
  REQUIRED_DOCUMENT_TYPES as BASE_DOCUMENT_TYPES,
} from '../../common/enums/document-type.enum';
import { DriverRequirementKey, RequirementMode } from '../../common/enums/driver-requirement.enum';
import { DriverOnlineStatus } from '../../common/enums/driver-online-status.enum';
import { VerificationStatus } from '../../common/enums/verification-status.enum';
import { EventBusService } from '../../messaging/event-bus.service';
import { LedgerService } from '../payments/ledger.service';
import { S3StorageService } from '../storage/s3-storage.service';
import { UsersService } from '../users/users.service';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_PRIVACY_SETTINGS,
  User,
} from '../users/entities/user.entity';
import { RegionsService } from '../regions/regions.service';
import { Region } from '../regions/entities/region.entity';
import { DriverLocationService } from './location/driver-location.service';
import { DriverProfile } from './entities/driver-profile.entity';
import { DriverDocument } from './entities/driver-document.entity';
import { DriverTaxiPermit } from './entities/driver-taxi-permit.entity';
import { Vehicle } from './entities/vehicle.entity';
import { DriversService } from './drivers.service';
import { DOCUMENT_AUTO_VERIFIER } from './verification/document-auto-verifier.interface';
import { NoOpDocumentAutoVerifier } from './verification/noop-document-auto-verifier';

describe('DriversService', () => {
  let service: DriversService;

  const regionId = '00000000-0000-4000-8000-000000000001';
  const userId = 'user-1';

  const user: User = {
    id: userId,
    phone: '+79280000001',
    name: null,
    photoUrl: null,
    role: Role.Client,
    language: 'ru',
    status: UserStatus.Active,
    privacySettings: DEFAULT_PRIVACY_SETTINGS,
    notificationSettings: DEFAULT_NOTIFICATION_SETTINGS,
    pdnConsentAt: new Date(),
    pdnConsentVersion: '1.0',
    assignedRegionId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const region: Region = {
    id: regionId,
    name: 'Республика Ингушетия',
    isActive: true,
    timezone: 'Europe/Moscow',
    currency: 'RUB',
    featureFlags: {},
    driverRequirements: {},
    complianceConfig: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  let driverStore: DriverProfile | null = null;
  let regionStore: Region = region;
  let permitStore: DriverTaxiPermit | null = null;
  const documentStore = new Map<string, DriverDocument>();

  const usersServiceMock = {
    getByIdOrThrow: jest.fn((id: string) => {
      if (id === userId) return Promise.resolve({ ...user });
      return Promise.reject(new Error('not found'));
    }),
    findByPhone: jest.fn((_phone?: string, _role?: Role): Promise<User | null> =>
      Promise.resolve(null),
    ),
  };

  const driversRepoMock = {
    findOne: jest.fn(({ where }: { where: Partial<DriverProfile> }) => {
      if (where.userId && driverStore?.userId === where.userId) {
        return Promise.resolve({ ...driverStore, vehicles: [], documents: [] });
      }
      if (where.id && driverStore?.id === where.id) {
        return Promise.resolve({ ...driverStore });
      }
      return Promise.resolve(null);
    }),
    findOneOrFail: jest.fn(({ where }: { where: Partial<DriverProfile> }) => {
      if (where.id === driverStore?.id) return Promise.resolve({ ...driverStore! });
      throw new Error('not found');
    }),
    find: jest.fn(() => Promise.resolve(driverStore ? [{ ...driverStore }] : [])),
    create: jest.fn(
      (data: Partial<DriverProfile>) => ({ ...data, id: 'driver-1' }) as DriverProfile,
    ),
    save: jest.fn((profile: DriverProfile) => {
      driverStore = {
        ...profile,
        vehicles: profile.vehicles ?? [],
        documents: profile.documents ?? [],
      };
      return Promise.resolve(driverStore);
    }),
    manager: {
      getRepository: jest.fn(() => ({
        save: jest.fn((u: User) => Promise.resolve(u)),
      })),
    },
  };

  const documentsRepoMock = {
    findOne: jest.fn(({ where }: { where: Partial<DriverDocument> }) => {
      for (const doc of documentStore.values()) {
        if (where.id && doc.id === where.id) return Promise.resolve(doc);
        if (
          where.driverId &&
          where.type &&
          doc.driverId === where.driverId &&
          doc.type === where.type
        ) {
          return Promise.resolve(doc);
        }
      }
      return Promise.resolve(null);
    }),
    find: jest.fn(({ where }: { where: Partial<DriverDocument> }) => {
      const docs = [...documentStore.values()].filter((d) => d.driverId === where.driverId);
      return Promise.resolve(docs);
    }),
    create: jest.fn(
      (data: Partial<DriverDocument>) =>
        ({ ...data, id: `doc-${documentStore.size + 1}` }) as DriverDocument,
    ),
    save: jest.fn((doc: DriverDocument) => {
      documentStore.set(doc.id, doc);
      return Promise.resolve(doc);
    }),
  };

  const vehiclesRepoMock = {
    findOne: jest.fn(() => Promise.resolve(null)),
    create: jest.fn((data: Partial<Vehicle>) => ({ ...data, id: 'vehicle-1' }) as Vehicle),
    save: jest.fn((v: Vehicle) => Promise.resolve(v)),
  };

  const permitsRepoMock = {
    findOne: jest.fn(({ where }: { where: Partial<DriverTaxiPermit> }) =>
      Promise.resolve(permitStore?.driverId === where.driverId ? permitStore : null),
    ),
    create: jest.fn(
      (data: Partial<DriverTaxiPermit>) => ({ ...data, id: 'permit-1' }) as DriverTaxiPermit,
    ),
    save: jest.fn((permit: DriverTaxiPermit) => {
      permitStore = permit;
      return Promise.resolve(permit);
    }),
  };

  const regionsServiceMock = {
    getRegionOrThrow: jest.fn((id: string) => {
      if (id === regionId) return Promise.resolve({ ...regionStore });
      return Promise.reject(new Error('not found'));
    }),
    findById: jest.fn((id: string) => Promise.resolve(id === regionId ? { ...regionStore } : null)),
    listActiveRegions: jest.fn(() => Promise.resolve([regionStore])),
  };

  const driverLocationMock = {
    updateLocation: jest.fn(),
    removeLocation: jest.fn(),
    findNearby: jest.fn(),
  };

  const storageMock = {
    buildDriverDocumentKey: jest.fn(() => 'drivers/driver-1/passport/1.jpg'),
    createUploadUrl: jest.fn(() =>
      Promise.resolve({ uploadUrl: 'https://s3/upload', storageKey: 'key', expiresInSec: 900 }),
    ),
    createDownloadUrl: jest.fn(() =>
      Promise.resolve({ downloadUrl: 'https://s3/download', expiresInSec: 300 }),
    ),
  };

  const eventBusMock = {
    publish: jest.fn(),
    publishAndWait: jest.fn(() => Promise.resolve()),
  };

  beforeEach(async () => {
    driverStore = null;
    permitStore = null;
    regionStore = region;
    documentStore.clear();
    jest.clearAllMocks();

    const moduleRef = await Test.createTestingModule({
      providers: [
        DriversService,
        { provide: getRepositoryToken(DriverProfile), useValue: driversRepoMock },
        { provide: getRepositoryToken(DriverDocument), useValue: documentsRepoMock },
        { provide: getRepositoryToken(Vehicle), useValue: vehiclesRepoMock },
        { provide: getRepositoryToken(DriverTaxiPermit), useValue: permitsRepoMock },
        { provide: RegionsService, useValue: regionsServiceMock },
        { provide: DriverLocationService, useValue: driverLocationMock },
        { provide: UsersService, useValue: usersServiceMock },
        { provide: S3StorageService, useValue: storageMock },
        { provide: EventBusService, useValue: eventBusMock },
        {
          provide: LedgerService,
          useValue: {
            getDriverBalance: jest.fn().mockResolvedValue(0),
            sumDriverCreditsSince: jest.fn().mockResolvedValue(0),
          },
        },
        { provide: DOCUMENT_AUTO_VERIFIER, useClass: NoOpDocumentAutoVerifier },
      ],
    }).compile();

    service = moduleRef.get(DriversService);
  });

  const registerDto = {
    fullName: 'Иванова Мария',
    birthDate: '1990-01-01',
    residenceAddress: 'г. Назрань',
    drivingExperienceYears: 5,
    regionId,
    vehicle: {
      make: 'Hyundai',
      model: 'Solaris',
      plateNumber: 'A123BC06',
      color: 'белый',
      year: 2020,
    },
  };

  it('не превращает клиента в водителя, если аккаунт водителя уже есть', async () => {
    usersServiceMock.findByPhone.mockResolvedValueOnce({
      id: 'driver-user',
      role: Role.Driver,
    } as User);
    await expect(service.register(userId, registerDto)).rejects.toMatchObject({
      response: { code: 'DRIVER_ACCOUNT_EXISTS' },
    });
  });

  it('регистрирует водителя и меняет роль на driver', async () => {
    const profile = await service.register(userId, registerDto);
    expect(profile.fullName).toBe('Иванова Мария');
    expect(profile.verificationStatus).toBe(VerificationStatus.Draft);
  });

  it('не даёт выйти на линию без верификации', async () => {
    await service.register(userId, registerDto);
    await expect(service.updateOnlineStatus(userId, 'online')).rejects.toMatchObject({
      response: { code: 'NOT_VERIFIED' },
    });
  });

  it('даёт выйти на линию после approved', async () => {
    await service.register(userId, registerDto);
    driverStore!.verificationStatus = VerificationStatus.Approved;
    const profile = await service.updateOnlineStatus(userId, 'online');
    expect(profile.onlineStatus).toBe(DriverOnlineStatus.Online);
  });

  it('перед поиском заказов записывает точку выхода на линию', async () => {
    await service.register(userId, registerDto);
    driverStore!.verificationStatus = VerificationStatus.Approved;

    const order: string[] = [];
    driverLocationMock.updateLocation.mockImplementationOnce(() => {
      order.push('location');
      return Promise.resolve();
    });
    eventBusMock.publishAndWait.mockImplementationOnce(() => {
      order.push('match');
      return Promise.resolve();
    });

    await service.updateOnlineStatus(userId, 'online', { lat: 43.22, lng: 44.77 });

    expect(driverLocationMock.updateLocation).toHaveBeenCalledWith(
      regionId,
      'driver-1',
      userId,
      43.22,
      44.77,
      expect.any(Number),
    );
    expect(eventBusMock.publishAndWait).toHaveBeenCalledWith('driver.available', {
      driverId: 'driver-1',
      regionId,
      notify: true,
    });
    expect(order).toEqual(['location', 'match']);
  });

  it('требует полный комплект документов перед submit', async () => {
    await service.register(userId, registerDto);
    await expect(service.submitForReview(userId)).rejects.toMatchObject({
      response: { code: 'DOCUMENTS_INCOMPLETE' },
    });
  });

  it('переводит в pending после загрузки всех документов', async () => {
    await service.register(userId, registerDto);
    for (const type of Object.values(DocumentType)) {
      await service.registerDocument(userId, {
        type,
        storageKey: `drivers/driver-1/${type}/file.jpg`,
        contentType: 'image/jpeg',
      });
    }
    const status = await service.syncVerificationStatus('driver-1');
    expect(status).toBe(VerificationStatus.Pending);
  });

  it('не выдаёт presign на файл неизвестного типа', async () => {
    await service.register(userId, registerDto);
    await expect(
      service.createDocumentUploadUrl(userId, {
        type: DocumentType.Passport,
        contentType: 'application/zip',
        contentLength: 1024,
      }),
    ).rejects.toMatchObject({ response: { code: 'INVALID_CONTENT_TYPE' } });
  });

  describe('разрешение на деятельность такси', () => {
    const permit = {
      number: 'АА-06-001234',
      issuingRegion: 'Республика Ингушетия',
      issuedAt: '2024-03-01',
      expiresAt: '2099-03-01',
    };

    const requirePermit = () => {
      regionStore = {
        ...region,
        driverRequirements: { [DriverRequirementKey.TaxiPermit]: RequirementMode.Required },
      };
    };

    const uploadDocuments = async (types: DocumentType[]) => {
      for (const type of types) {
        await service.registerDocument(userId, {
          type,
          storageKey: `drivers/driver-1/${type}/file.jpg`,
          contentType: 'image/jpeg',
        });
      }
    };

    it('не требуется в регионе без такого требования', async () => {
      const profile = await service.register(userId, registerDto);
      expect(profile.verificationStatus).toBe(VerificationStatus.Draft);
    });

    it('сохраняется, если водитель заполнил необязательный блок', async () => {
      await service.register(userId, { ...registerDto, taxiPermit: permit });
      expect(permitStore).toMatchObject({ number: permit.number, expiresAt: permit.expiresAt });
    });

    it('обязателен для анкеты в регионе, который его требует', async () => {
      requirePermit();
      await expect(service.register(userId, registerDto)).rejects.toMatchObject({
        response: { code: 'TAXI_PERMIT_REQUIRED' },
      });
    });

    it('отклоняет просроченное разрешение', async () => {
      requirePermit();
      await expect(
        service.register(userId, {
          ...registerDto,
          taxiPermit: { ...permit, expiresAt: '2025-01-01' },
        }),
      ).rejects.toMatchObject({ response: { code: 'TAXI_PERMIT_EXPIRED' } });
    });

    it('добавляет скан разрешения в обязательный комплект документов', async () => {
      requirePermit();
      await service.register(userId, { ...registerDto, taxiPermit: permit });

      await uploadDocuments(BASE_DOCUMENT_TYPES);
      expect(await service.syncVerificationStatus('driver-1')).toBe(VerificationStatus.Draft);

      await uploadDocuments([DocumentType.TaxiPermit]);
      expect(await service.syncVerificationStatus('driver-1')).toBe(VerificationStatus.Pending);
    });

    it('после замены отклонённых фото возвращает анкету на проверку', async () => {
      await service.register(userId, registerDto);
      for (const type of Object.values(DocumentType)) {
        await service.registerDocument(userId, {
          type,
          storageKey: `drivers/driver-1/${type}/old.jpg`,
          contentType: 'image/jpeg',
        });
      }
      const selfie = [...documentStore.values()].find((d) => d.type === DocumentType.Selfie)!;
      selfie.status = DocumentStatus.Rejected;
      selfie.rejectionReason = 'Лицо не видно';
      documentStore.set(selfie.id, selfie);
      driverStore!.verificationStatus = VerificationStatus.Rejected;

      const replaced = await service.registerDocument(userId, {
        type: DocumentType.Selfie,
        storageKey: 'drivers/driver-1/selfie/new.jpg',
        contentType: 'image/jpeg',
      });

      expect(replaced.status).toBe(DocumentStatus.Pending);
      expect(replaced.replacedAfterRejection).toBe(true);
      expect(replaced.rejectionReason).toBe('Лицо не видно');
      expect(await service.syncVerificationStatus('driver-1')).toBe(VerificationStatus.InReview);
    });

    it('не одобряет к работе, пока есть отклонённые фото', async () => {
      await service.register(userId, registerDto);
      await service.registerDocument(userId, {
        type: DocumentType.Selfie,
        storageKey: 'drivers/driver-1/selfie/file.jpg',
        contentType: 'image/jpeg',
      });
      const selfie = [...documentStore.values()].find((d) => d.type === DocumentType.Selfie)!;
      selfie.status = DocumentStatus.Rejected;
      documentStore.set(selfie.id, selfie);

      await expect(service.approveDriverVerification('mod-1', 'driver-1')).rejects.toMatchObject({
        response: { code: 'REJECTED_DOCUMENTS_REMAIN' },
      });
    });

    it('не пускает на линию с истёкшим разрешением', async () => {
      await service.register(userId, { ...registerDto, taxiPermit: permit });
      requirePermit();
      driverStore!.verificationStatus = VerificationStatus.Approved;
      permitStore = { ...permitStore!, expiresAt: '2020-01-01' };

      await expect(service.updateOnlineStatus(userId, 'online')).rejects.toMatchObject({
        response: { code: 'TAXI_PERMIT_EXPIRED' },
      });
    });
  });

  it('отдаёт клиенту только свободных водителей рядом', async () => {
    driverStore = {
      id: 'online-1',
      regionId,
      onlineStatus: DriverOnlineStatus.Online,
      verificationStatus: VerificationStatus.Approved,
    } as DriverProfile;
    driverLocationMock.findNearby.mockResolvedValue([
      {
        driverId: 'online-1',
        userId: 'secret-user',
        lat: 43.22,
        lng: 44.77,
        rating: 4.9,
        distanceM: 120,
      },
      {
        driverId: 'offline-1',
        userId: 'other',
        lat: 43.23,
        lng: 44.78,
        rating: 5,
        distanceM: 400,
      },
    ]);

    await expect(service.listNearbyOnline(regionId, 43.21, 44.76)).resolves.toEqual([
      { id: 'online-1', lat: 43.22, lng: 44.77 },
    ]);
    expect(driverLocationMock.findNearby).toHaveBeenCalledWith(regionId, 43.21, 44.76, 10, 50);
  });

  describe('возврат на линию после поездки', () => {
    const putDriver = (
      onlineStatus: DriverOnlineStatus,
      verificationStatus = VerificationStatus.Approved,
    ) => {
      driverStore = {
        id: 'driver-1',
        userId,
        regionId,
        onlineStatus,
        verificationStatus,
      } as DriverProfile;
    };

    it('занятого водителя возвращает на линию и ищет ему заказ', async () => {
      putDriver(DriverOnlineStatus.Busy);

      await service.markOnlineAfterTrip(userId);

      expect(driverStore!.onlineStatus).toBe(DriverOnlineStatus.Online);
      expect(eventBusMock.publishAndWait).toHaveBeenCalledWith(
        'driver.available',
        expect.objectContaining({ driverId: 'driver-1' }),
      );
    });

    it('не поднимает на линию водителя, который уже ушёл с неё', async () => {
      putDriver(DriverOnlineStatus.Offline);

      await service.markOnlineAfterTrip(userId);

      expect(driverStore!.onlineStatus).toBe(DriverOnlineStatus.Offline);
      expect(eventBusMock.publishAndWait).not.toHaveBeenCalled();
    });

    it('водителя без допуска снимает с линии, а не оставляет занятым', async () => {
      putDriver(DriverOnlineStatus.Busy, VerificationStatus.Rejected);

      await service.markOnlineAfterTrip(userId);

      expect(driverStore!.onlineStatus).toBe(DriverOnlineStatus.Offline);
      expect(driverLocationMock.removeLocation).toHaveBeenCalledWith(regionId, 'driver-1');
      expect(eventBusMock.publishAndWait).not.toHaveBeenCalled();
    });
  });

  describe('точка водителя', () => {
    it('не принимает точку от водителя, который не на линии', async () => {
      driverStore = {
        id: 'driver-1',
        userId,
        regionId,
        onlineStatus: DriverOnlineStatus.Offline,
      } as DriverProfile;

      await expect(service.updateLocation(userId, 43.22, 44.77)).rejects.toMatchObject({
        response: { code: 'DRIVER_NOT_ONLINE' },
      });
      expect(driverLocationMock.updateLocation).not.toHaveBeenCalled();
    });

    it('пишет точку занятого водителя', async () => {
      driverStore = {
        id: 'driver-1',
        userId,
        regionId,
        onlineStatus: DriverOnlineStatus.Busy,
        rating: '4.8',
      } as DriverProfile;

      await service.updateLocation(userId, 43.22, 44.77);

      expect(driverLocationMock.updateLocation).toHaveBeenCalledWith(
        regionId,
        'driver-1',
        userId,
        43.22,
        44.77,
        4.8,
      );
    });
  });
});
