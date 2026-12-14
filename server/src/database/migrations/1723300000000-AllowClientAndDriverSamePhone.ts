import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Один телефон — два аккаунта: клиент и водитель.
 * Уникальность переносится с телефона на пару (телефон, роль).
 */
export class AllowClientAndDriverSamePhone1723300000000 implements MigrationInterface {
  name = 'AllowClientAndDriverSamePhone1723300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "uq_users_phone";`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_users_phone_role" ON "users" ("phone", "role");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "uq_users_phone_role";`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_users_phone" ON "users" ("phone");
    `);
  }
}
