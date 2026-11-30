import { MigrationInterface, QueryRunner } from 'typeorm';

export class DropRedundantSettlementIndex1733000001000 implements MigrationInterface {
  name = 'DropRedundantSettlementIndex1733000001000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // bet_id is already the primary key, so this partial unique index adds no constraint.
    await queryRunner.query('DROP INDEX IF EXISTS idx_bet_settled_once');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bet_settled_once
        ON bet_settlements (bet_id) WHERE status = 'settled'
    `);
  }
}
