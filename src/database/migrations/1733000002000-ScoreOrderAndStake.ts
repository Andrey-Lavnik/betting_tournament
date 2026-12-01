import { MigrationInterface, QueryRunner } from 'typeorm';

export class ScoreOrderAndStake1733000002000 implements MigrationInterface {
  name = 'ScoreOrderAndStake1733000002000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE player_scores
        ADD COLUMN score_changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    `);
    await queryRunner.query(`UPDATE player_scores SET score_changed_at = updated_at`);
    await queryRunner.query(`
      ALTER TABLE bet_settlements
        ADD COLUMN stake NUMERIC(20,4)
    `);
    await queryRunner.query('DROP INDEX IF EXISTS idx_scores_leaderboard');
    await queryRunner.query(`
      CREATE INDEX idx_scores_leaderboard
        ON player_scores (total_usd DESC, score_changed_at ASC, player_id ASC)
    `);

    // Zero scores share one last place and stay out of the positive ranking.
    await queryRunner.query('SET ROLE mv_refresher');
    await queryRunner.query('DROP MATERIALIZED VIEW IF EXISTS player_ranks');
    await queryRunner.query(`
      CREATE MATERIALIZED VIEW player_ranks AS
      SELECT player_id,
             total_usd,
             score_changed_at,
             CASE
               WHEN total_usd > 0 THEN RANK() OVER (
                 PARTITION BY (total_usd > 0)
                 ORDER BY total_usd DESC, score_changed_at ASC, player_id ASC
               )
               ELSE COUNT(*) FILTER (WHERE total_usd > 0) OVER () + 1
             END::int AS rank
      FROM player_scores
      WITH DATA
    `);
    await queryRunner.query('CREATE UNIQUE INDEX player_ranks_player_id_uq ON player_ranks (player_id)');
    await queryRunner.query(`
      CREATE INDEX player_ranks_top_idx
        ON player_ranks (rank ASC)
        INCLUDE (player_id, total_usd)
        WHERE total_usd > 0
    `);
    await queryRunner.query(`
      CREATE INDEX player_ranks_score_idx
        ON player_ranks (total_usd DESC, score_changed_at ASC, player_id ASC)
    `);
    await queryRunner.query('GRANT SELECT ON player_ranks TO scoring_app');
    await queryRunner.query('RESET ROLE');
    await queryRunner.query(`
      UPDATE mv_refresh_state SET last_refreshed_at = now() WHERE mv_name = 'player_ranks'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('SET ROLE mv_refresher');
    await queryRunner.query('DROP MATERIALIZED VIEW IF EXISTS player_ranks');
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
    await queryRunner.query('DROP INDEX IF EXISTS idx_scores_leaderboard');
    await queryRunner.query(`
      CREATE INDEX idx_scores_leaderboard
        ON player_scores (total_usd DESC, player_id ASC)
        INCLUDE (updated_at)
    `);
    await queryRunner.query('ALTER TABLE bet_settlements DROP COLUMN IF EXISTS stake');
    await queryRunner.query('ALTER TABLE player_scores DROP COLUMN IF EXISTS score_changed_at');
  }
}
