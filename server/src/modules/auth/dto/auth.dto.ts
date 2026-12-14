import { Matches, IsString, Length, IsOptional, IsIn } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Role } from '../../../common/enums/role.enum';
import { normalizePhone } from '../phone.util';

const ACCOUNT_ROLES = [Role.Client, Role.Driver] as const;

export class OtpRequestDto {
  @ApiProperty({ example: '+79280000000', description: 'Номер телефона в формате +7XXXXXXXXXX' })
  @Transform(({ value }) => normalizePhone(value))
  @Matches(/^\+7\d{10}$/, { message: 'Некорректный номер телефона (ожидается +7XXXXXXXXXX)' })
  phone!: string;

  @ApiPropertyOptional({
    enum: ACCOUNT_ROLES,
    default: Role.Client,
    description: 'Какой аккаунт открыть на этом номере. По умолчанию — клиент',
  })
  @IsOptional()
  @IsIn(ACCOUNT_ROLES, { message: 'Роль входа может быть только client или driver' })
  role?: Role.Client | Role.Driver;
}

export class OtpVerifyDto {
  @ApiProperty({ example: '+79280000000' })
  @Transform(({ value }) => normalizePhone(value))
  @Matches(/^\+7\d{10}$/, { message: 'Некорректный номер телефона (ожидается +7XXXXXXXXXX)' })
  phone!: string;

  @ApiProperty({ example: '1234', description: 'Код из SMS' })
  @IsString()
  @Length(4, 6)
  code!: string;

  @ApiPropertyOptional({
    enum: ACCOUNT_ROLES,
    default: Role.Client,
    description: 'Какой аккаунт открыть на этом номере. По умолчанию — клиент',
  })
  @IsOptional()
  @IsIn(ACCOUNT_ROLES, { message: 'Роль входа может быть только client или driver' })
  role?: Role.Client | Role.Driver;
}

export class RefreshDto {
  @ApiProperty()
  @IsString()
  refreshToken!: string;
}

export class LogoutDto {
  @ApiProperty()
  @IsString()
  refreshToken!: string;
}
