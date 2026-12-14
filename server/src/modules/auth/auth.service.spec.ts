import { Test } from '@nestjs/testing';
import { Role } from '../../common/enums/role.enum';
import { UserStatus } from '../../common/enums/user-status.enum';
import { UsersService } from '../users/users.service';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_PRIVACY_SETTINGS,
  type User,
} from '../users/entities/user.entity';
import { AuthEventsService } from './auth-events.service';
import { AuthService } from './auth.service';
import { MobileIdService } from './mobile-id/mobile-id.service';
import { OtpService } from './otp/otp.service';
import { TokenService } from './token/token.service';

function account(role: Role.Client | Role.Driver): User {
  return {
    id: role === Role.Driver ? 'driver-id' : 'client-id',
    phone: '+79280000000',
    name: null,
    photoUrl: null,
    role,
    language: 'ru',
    status: UserStatus.Active,
    privacySettings: DEFAULT_PRIVACY_SETTINGS,
    notificationSettings: DEFAULT_NOTIFICATION_SETTINGS,
    pdnConsentAt: new Date('2026-01-01T00:00:00Z'),
    pdnConsentVersion: '1.0',
    assignedRegionId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

describe('AuthService', () => {
  let service: AuthService;
  const users = { findOrCreateAccount: jest.fn() };
  const tokens = {
    issueForUser: jest.fn().mockResolvedValue({
      accessToken: 'a',
      refreshToken: 'r',
      expiresInSec: 900,
    }),
  };
  const events = { record: jest.fn() };
  const otp = { verify: jest.fn().mockResolvedValue(true) };
  const mobileId = {
    isEnabled: jest.fn().mockReturnValue(false),
    hasSession: jest.fn().mockResolvedValue(false),
    refresh: jest.fn(),
    claimConfirmed: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    otp.verify.mockResolvedValue(true);
    mobileId.isEnabled.mockReturnValue(false);
    tokens.issueForUser.mockResolvedValue({
      accessToken: 'a',
      refreshToken: 'r',
      expiresInSec: 900,
    });

    const moduleRef = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: OtpService, useValue: otp },
        { provide: MobileIdService, useValue: mobileId },
        { provide: UsersService, useValue: users },
        { provide: TokenService, useValue: tokens },
        { provide: AuthEventsService, useValue: events },
      ],
    }).compile();
    service = moduleRef.get(AuthService);
  });

  it('вход водителя открывает водительский аккаунт того же номера', async () => {
    users.findOrCreateAccount.mockResolvedValue({ user: account(Role.Driver), isNew: true });

    const result = await service.verifyOtp('+79280000000', '1234', { accountRole: Role.Driver });

    expect(users.findOrCreateAccount).toHaveBeenCalledWith('+79280000000', Role.Driver);
    expect(result.user.role).toBe(Role.Driver);
    expect(result.user.id).toBe('driver-id');
    expect(result.isNewUser).toBe(true);
  });

  it('без роли открывает клиентский аккаунт и не трогает водителя', async () => {
    users.findOrCreateAccount.mockResolvedValue({ user: account(Role.Client), isNew: false });

    const result = await service.verifyOtp('+79280000000', '1234');

    expect(users.findOrCreateAccount).toHaveBeenCalledWith('+79280000000', Role.Client);
    expect(result.user.role).toBe(Role.Client);
    expect(result.user.id).toBe('client-id');
  });

  it('подтверждение SIM-push тоже выбирает аккаунт приложения', async () => {
    mobileId.isEnabled.mockReturnValue(true);
    mobileId.refresh.mockResolvedValue('confirmed');
    mobileId.claimConfirmed.mockResolvedValue(true);
    users.findOrCreateAccount.mockResolvedValue({ user: account(Role.Driver), isNew: false });

    const result = await service.pollOtp('+79280000000', { accountRole: Role.Driver });

    expect(users.findOrCreateAccount).toHaveBeenCalledWith('+79280000000', Role.Driver);
    expect(result).toMatchObject({
      method: 'mobile-id',
      status: 'confirmed',
      user: { id: 'driver-id', role: Role.Driver },
    });
  });
});
