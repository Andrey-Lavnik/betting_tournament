import { Pool } from 'pg';

const databaseUrl = process.env.DATABASE_URL;
const refreshUrl = process.env.MV_REFRESH_DATABASE_URL ?? databaseUrl;
const players = Math.max(1, Number(process.env.BENCHMARK_PLAYERS ?? 100_000));
const repetitions = Math.max(20, Number(process.env.BENCHMARK_REPETITIONS ?? 200));
const allowReset = process.env.BENCHMARK_ALLOW_RESET === 'true';

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

async function measure(pool: Pool, query: string, values: unknown[] = []): Promise<{ p50Ms: number; p99Ms: number }> {
  const samples: number[] = [];
  for (let index = 0; index < repetitions; index += 1) {
    const start = process.hrtime.bigint();
    await pool.query(query, values);
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  return { p50Ms: Number(percentile(samples, 0.50).toFixed(3)), p99Ms: Number(percentile(samples, 0.99).toFixed(3)) };
}

async function main(): Promise<void> {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  if (!allowReset) {
    throw new Error('Refusing to modify player_scores. Set BENCHMARK_ALLOW_RESET=true only for a dedicated, disposable benchmark database.');
  }

  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const refreshPool = new Pool({ connectionString: refreshUrl, max: 1 });
  let benchmarkDataPrepared = false;
  try {
    const existing = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM player_scores) AS scores,
        (SELECT count(*)::int FROM bet_settlements) AS settlements,
        (SELECT count(*)::int FROM processed_events) AS events
    `);
    const counts = existing.rows[0] as { scores: number; settlements: number; events: number };
    if (counts.scores || counts.settlements || counts.events) {
      throw new Error(`Benchmark DB is not empty (player_scores=${counts.scores}, bet_settlements=${counts.settlements}, processed_events=${counts.events}). Use a fresh disposable database.`);
    }
    benchmarkDataPrepared = true;

    await pool.query(`
      INSERT INTO player_scores (player_id, total_usd)
      SELECT gen_random_uuid(), round((random() * 100000)::numeric, 4)
      FROM generate_series(1, $1)
    `, [players]);
    await pool.query('VACUUM (ANALYZE) player_scores');
    await refreshPool.query('REFRESH MATERIALIZED VIEW CONCURRENTLY player_ranks');
    await refreshPool.query(`UPDATE mv_refresh_state SET last_refreshed_at = now() WHERE mv_name = 'player_ranks'`);

    const target = await pool.query(
      `SELECT player_id, total_usd::text AS score, score_changed_at
       FROM player_scores
       WHERE total_usd > 0
       ORDER BY total_usd DESC, score_changed_at ASC, player_id ASC
       OFFSET $1 LIMIT 1`,
      [Math.floor(players / 2)],
    );
    const playerId = target.rows[0].player_id as string;
    const score = target.rows[0].score as string;
    const changedAt = target.rows[0].score_changed_at as Date;

    const baselineTop = await measure(pool, `SELECT player_id, total_usd FROM player_scores WHERE total_usd > 0 ORDER BY total_usd DESC, score_changed_at ASC, player_id ASC LIMIT 100`);
    const baselineRank = await measure(pool, `
      SELECT 1 + COUNT(*) AS rank
      FROM player_scores
      WHERE total_usd > 0
        AND (
          total_usd > $1::numeric
          OR (total_usd = $1::numeric AND score_changed_at < $2)
          OR (total_usd = $1::numeric AND score_changed_at = $2 AND player_id < $3)
        )`, [score, changedAt, playerId]);
    const mvTop = await measure(pool, `SELECT player_id, total_usd, rank FROM player_ranks WHERE total_usd > 0 ORDER BY rank ASC LIMIT 100`);
    const mvRank = await measure(pool, `SELECT player_id, total_usd, rank FROM player_ranks WHERE player_id = $1`, [playerId]);

    const explain = await pool.query(`EXPLAIN (ANALYZE, BUFFERS) SELECT player_id, total_usd FROM player_scores WHERE total_usd > 0 ORDER BY total_usd DESC, score_changed_at ASC, player_id ASC LIMIT 100`);
    const mvExplain = await pool.query(`EXPLAIN (ANALYZE, BUFFERS) SELECT player_id, total_usd, rank FROM player_ranks WHERE total_usd > 0 ORDER BY rank ASC LIMIT 100`);
    process.stdout.write(JSON.stringify({
      players,
      repetitions,
      baseline: { top100: baselineTop, playerRank: baselineRank },
      materializedView: { top100: mvTop, playerRank: mvRank },
      explain: { baselineTop: explain.rows.map((row) => row['QUERY PLAN']), mvTop: mvExplain.rows.map((row) => row['QUERY PLAN']) },
    }, null, 2) + '\n');
  } finally {
    try {
      if (benchmarkDataPrepared) {
        await pool.query('TRUNCATE TABLE player_scores');
        await refreshPool.query('REFRESH MATERIALIZED VIEW CONCURRENTLY player_ranks');
        await refreshPool.query(`UPDATE mv_refresh_state SET last_refreshed_at = now() WHERE mv_name = 'player_ranks'`);
      }
    } finally {
      await refreshPool.end();
      await pool.end();
    }
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
