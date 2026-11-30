import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitialSchema1733000000000 implements MigrationInterface {
  name = 'InitialSchema1733000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE player_scores (
        player_id UUID PRIMARY KEY,
        total_usd NUMERIC(20,4) NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT chk_total_nonneg CHECK (total_usd >= 0)
      ) WITH (fillfactor = 70)
    `);
    await queryRunner.query(`
      CREATE INDEX idx_scores_leaderboard
        ON player_scores (total_usd DESC, player_id ASC)
        INCLUDE (updated_at)
    `);
    await queryRunner.query(`
      ALTER TABLE player_scores SET (
        autovacuum_vacuum_scale_factor = 0.02,
        autovacuum_vacuum_threshold = 1000,
        autovacuum_analyze_scale_factor = 0.01
      )
    `);

    await queryRunner.query(`
      CREATE TABLE bet_settlements (
        bet_id UUID PRIMARY KEY,
        player_id UUID NOT NULL,
        settled_event_id UUID,
        points_usd NUMERIC(20,4),
        status VARCHAR(20) NOT NULL,
        settled_at TIMESTAMPTZ,
        rolled_back_at TIMESTAMPTZ,
        rollback_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query('CREATE INDEX idx_settlements_player ON bet_settlements (player_id)');
    await queryRunner.query(`
      CREATE INDEX idx_settlements_pending
        ON bet_settlements (created_at) WHERE status = 'pending_rollback'
    `);

    await queryRunner.query(`
      CREATE TABLE processed_events (
        event_id UUID PRIMARY KEY,
        bet_id UUID NOT NULL,
        event_type VARCHAR(20) NOT NULL,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query('CREATE INDEX idx_processed_events_retention ON processed_events (processed_at)');

    await queryRunner.query(`
      CREATE TABLE mv_refresh_state (
        mv_name VARCHAR(64) PRIMARY KEY,
        last_refreshed_at TIMESTAMPTZ NOT NULL
      )
    `);

    // A dedicated login owns the MV so its CONCURRENTLY refresh privilege is explicit.
    await queryRunner.query('GRANT SELECT ON player_scores TO mv_refresher');
    await queryRunner.query('GRANT SELECT, INSERT, UPDATE ON mv_refresh_state TO mv_refresher');
    await queryRunner.query('SET ROLE mv_refresher');
    await queryRunner.query(`
      CREATE MATERIALIZED VIEW player_ranks AS
      SELECT player_id,
             total_usd,
             RANK() OVER (ORDER BY total_usd DESC, player_id ASC)::int AS rank
      FROM player_scores
      WITH DATA
    `);
    await queryRunner.query('CREATE UNIQUE INDEX player_ranks_player_id_uq ON player_ranks (player_id)');
    await queryRunner.query('CREATE INDEX player_ranks_rank_idx ON player_ranks (rank)');
    await queryRunner.query('CREATE INDEX player_ranks_score_idx ON player_ranks (total_usd DESC, player_id ASC)');
    await queryRunner.query('GRANT SELECT ON player_ranks TO scoring_app');
    await queryRunner.query('RESET ROLE');
    await queryRunner.query(`
      INSERT INTO mv_refresh_state (mv_name, last_refreshed_at)
      VALUES ('player_ranks', now())
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP MATERIALIZED VIEW IF EXISTS player_ranks');
    await queryRunner.query('DROP TABLE IF EXISTS mv_refresh_state');
    await queryRunner.query('DROP TABLE IF EXISTS processed_events');
    await queryRunner.query('DROP TABLE IF EXISTS bet_settlements');
    await queryRunner.query('DROP TABLE IF EXISTS player_scores');
  }
}
