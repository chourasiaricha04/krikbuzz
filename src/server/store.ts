import {
  applyBall, bucketFor, buildBall, newGame, scorePrediction, upcomingOvers, BUCKETS,
  type Ball, type BallEffects, type Bucket, type Delivery, type MatchConfig, type MatchState, type OverRef,
} from '../shared/cricket.ts';
import type { SeedMatch } from '../shared/teams.ts';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { templateCommentary } from './commentary.ts';

export interface MatchRow extends MatchConfig {
  title: string; venue: string; loops: boolean; status: 'upcoming' | 'live' | 'completed';
  state: MatchState; last_seq: number; sim_running: boolean; sim_owner: string | null;
}
export interface LeaderRow { rank: number; userId: number; name: string; points: number; predictions: number; correct: number }
export interface Summary { game: number; innings: number; headline: string; highlights: string[]; source: string }

/** Fans predict the next over only. */
const PREDICT_AHEAD = 1;
const LEASE_SECONDS = 4;

const ballFromRow = (r: any): Ball => ({ ...r.payload, commentary: r.commentary, commentarySource: r.commentary_source });

export class LeaseLost extends Error {}

export function createStore(db: Db) {
  async function getMatch(id: string): Promise<MatchRow> {
    const { rows } = await db.query<MatchRow>('SELECT * FROM matches WHERE id = $1', [id]);
    if (!rows[0]) throw new ApiError(404, 'match_not_found', 'There is no match with that id.');
    return rows[0];
  }

  return {
    db,
    getMatch,

    async seed(matches: SeedMatch[]) {
      for (const m of matches) {
        await db.query(
          `INSERT INTO matches (id, title, venue, overs, teams, loops, status, state, sim_running)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$6) ON CONFLICT (id) DO NOTHING`,
          [m.id, m.title, m.venue, m.overs, JSON.stringify(m.teams), m.loops, m.loops ? 'live' : 'upcoming', JSON.stringify(newGame(m, 1))]);
        // A changed match length or line-up cannot apply mid-innings, so start the next game with it.
        const row = await getMatch(m.id);
        if (row.overs !== m.overs) {
          await db.query('UPDATE matches SET overs = $2, teams = $3, state = $4 WHERE id = $1',
            [m.id, m.overs, JSON.stringify(m.teams), JSON.stringify(newGame(m, row.state.game + 1, row.state.result))]);
        }
      }
    },

    async listMatches(): Promise<MatchRow[]> {
      return (await db.query<MatchRow>('SELECT * FROM matches ORDER BY loops DESC, id')).rows;
    },

    async ballsSince(matchId: string, since: number, limit?: number): Promise<Ball[]> {
      const { rows } = await db.query(
        `SELECT payload, commentary, commentary_source FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ${limit ? 'LIMIT ' + Number(limit) : ''}`,
        [matchId, since]);
      return rows.map(ballFromRow);
    },
    async recentBalls(matchId: string, game: number, limit: number): Promise<Ball[]> {
      const { rows } = await db.query(
        'SELECT payload, commentary, commentary_source FROM balls WHERE match_id = $1 AND game = $2 ORDER BY seq DESC LIMIT $3',
        [matchId, game, limit]);
      return rows.map(ballFromRow);
    },

    /**
     * Bowl one ball. Everything a ball changes happens in a single transaction that holds the
     * match row: the sequence number, the ball, the scorecard and the predictions it settles.
     * Predictions take the same lock, so none can slip in after the over's first ball.
     */
    async recordBall(matchId: string, owner: string | null, decide: (c: MatchRow) => Delivery): Promise<{ ball: Ball; state: MatchState; effects: BallEffects; match: MatchRow }> {
      return db.tx(async (q) => {
        const match = (await q.query<MatchRow>('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId])).rows[0];
        if (!match) throw new ApiError(404, 'match_not_found', 'There is no match with that id.');
        if (owner !== null && (match.sim_owner !== owner || !match.sim_running)) throw new LeaseLost();
        const seq = match.last_seq + 1;
        const ball = buildBall(match, match.state, decide(match), seq, new Date().toISOString(), match.loops);
        ball.commentary = templateCommentary(ball);
        const { state, effects } = applyBall(match, match.state, ball);
        const { commentary, commentarySource, ...payload } = ball;
        await q.query(
          `INSERT INTO balls (match_id, seq, game, innings, over_no, runs, is_wicket, payload, commentary, commentary_source)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [matchId, seq, ball.game, ball.innings, ball.over, ball.runs, !!ball.wicket, JSON.stringify(payload), commentary, commentarySource]);
        const finished = effects.matchEnded && !match.loops;
        await q.query(
          `UPDATE matches SET state = $2, last_seq = $3, status = $4, sim_running = sim_running AND NOT $5,
             sim_expires = now() + interval '${LEASE_SECONDS} seconds' WHERE id = $1`,
          [matchId, JSON.stringify(state), seq, finished ? 'completed' : 'live', finished]);

        if (effects.overEnded) {
          const { game, innings, over, runs } = effects.overEnded;
          const actual = bucketFor(runs);
          const points = Object.fromEntries(BUCKETS.map((b) => [b, scorePrediction(b, actual)]));
          await q.query(
            `UPDATE predictions SET status = 'scored', actual_runs = $5,
               points = CASE bucket WHEN '0-5' THEN $6::int WHEN '6-10' THEN $7::int ELSE $8::int END
             WHERE match_id = $1 AND game = $2 AND innings = $3 AND over_no = $4 AND status = 'pending'`,
            [matchId, game, innings, over, runs, points['0-5'], points['6-10'], points['11+']]);
        }
        if (effects.inningsEnded) {
          // The innings ended early: overs that were never bowled cannot be scored.
          await q.query(
            `UPDATE predictions SET status = 'void' WHERE match_id = $1 AND game = $2 AND innings = $3 AND status = 'pending'`,
            [matchId, effects.inningsEnded.game, effects.inningsEnded.innings]);
        }
        return { ball, state, effects, match };
      });
    },

    async setCommentary(matchId: string, seq: number, text: string) {
      await db.query(`UPDATE balls SET commentary = $3, commentary_source = 'ai' WHERE match_id = $1 AND seq = $2`, [matchId, seq, text]);
    },

    // --- simulator ownership -------------------------------------------------
    /** Take or renew the right to bowl. Only one instance holds a match at a time. */
    async claimMatches(owner: string): Promise<string[]> {
      const { rows } = await db.query<{ id: string }>(
        `UPDATE matches SET sim_owner = $1, sim_expires = now() + interval '${LEASE_SECONDS} seconds'
         WHERE sim_running AND (sim_owner IS NULL OR sim_owner = $1 OR sim_expires < now()) RETURNING id`, [owner]);
      return rows.map((r) => r.id);
    },
    async releaseMatches(owner: string) {
      await db.query('UPDATE matches SET sim_owner = NULL WHERE sim_owner = $1', [owner]);
    },
    async startSimulation(matchId: string): Promise<{ alreadyRunning: boolean }> {
      return db.tx(async (q) => {
        const m = (await q.query<MatchRow>('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId])).rows[0];
        if (!m) throw new ApiError(404, 'match_not_found', 'There is no match with that id.');
        if (m.sim_running) return { alreadyRunning: true };
        const state = m.state.complete ? newGame(m, m.state.game + 1, m.state.result) : m.state;
        await q.query(`UPDATE matches SET sim_running = true, sim_owner = NULL, status = 'live', state = $2 WHERE id = $1`, [matchId, JSON.stringify(state)]);
        return { alreadyRunning: false };
      });
    },
    /** Optional: drop the demo's oldest games. Off by default, so every delivery stays stored. */
    async prune(matchId: string, game: number, keep: number) {
      if (keep <= 0) return;
      await db.query('DELETE FROM balls WHERE match_id = $1 AND game <= $2', [matchId, game - keep]);
    },

    // --- predictions ---------------------------------------------------------
    async predict(matchId: string, userId: number, input: { innings: number; over: number; bucket: Bucket }) {
      return db.tx(async (q) => {
        const m = (await q.query<MatchRow>('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId])).rows[0];
        if (!m) throw new ApiError(404, 'match_not_found', 'There is no match with that id.');
        if (input.over > m.overs) throw new ApiError(400, 'invalid_over', `This match has ${m.overs} overs an innings.`);
        const open = upcomingOvers(m, m.state, PREDICT_AHEAD, m.loops);
        const ref = open.find((o) => o.innings === input.innings && o.over === input.over);
        if (!ref) {
          const next = open[0];
          throw new ApiError(409, 'prediction_locked', next
            ? `Predictions for that over are closed. The next over is innings ${next.innings}, over ${next.over}.`
            : 'This match has no overs left to predict.');
        }
        const { rows } = await q.query(
          `INSERT INTO predictions (match_id, game, innings, over_no, user_id, bucket) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (match_id, game, innings, over_no, user_id) DO NOTHING RETURNING id`,
          [matchId, ref.game, ref.innings, ref.over, userId, input.bucket]);
        if (!rows[0]) throw new ApiError(409, 'already_predicted', 'You have already predicted this over.');
        return { id: rows[0].id as number, ...ref, bucket: input.bucket, status: 'pending', points: 0, actualRuns: null };
      });
    },
    async myPredictions(matchId: string, userId: number) {
      const { rows } = await db.query(
        `SELECT id, game, innings, over_no AS over, bucket, status, points, actual_runs AS "actualRuns"
         FROM predictions WHERE match_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT 20`, [matchId, userId]);
      return rows;
    },
    async leaderboard(matchId: string, game: number | null, limit = 50): Promise<LeaderRow[]> {
      const { rows } = await db.query<LeaderRow>(
        `SELECT rank() OVER (ORDER BY sum(p.points) DESC)::int AS rank, u.id AS "userId", u.name,
                sum(p.points)::int AS points, count(*)::int AS predictions,
                count(*) FILTER (WHERE p.points = 10)::int AS correct
         FROM predictions p JOIN users u ON u.id = p.user_id
         WHERE p.match_id = $1 AND p.status <> 'void' AND ($2::int IS NULL OR p.game = $2)
         GROUP BY u.id, u.name ORDER BY points DESC, correct DESC, min(p.id) LIMIT $3`, [matchId, game, limit]);
      return rows;
    },

    // --- chat ----------------------------------------------------------------
    async addChat(matchId: string, user: { id: number; name: string }, text: string) {
      const { rows } = await db.query('INSERT INTO chat_messages (match_id, user_id, text) VALUES ($1,$2,$3) RETURNING id, created_at', [matchId, user.id, text]);
      return { id: rows[0].id as number, userId: user.id, name: user.name, text, ts: new Date(rows[0].created_at).toISOString() };
    },
    async chatHistory(matchId: string, limit = 50) {
      const { rows } = await db.query(
        `SELECT c.id, c.user_id AS "userId", u.name, c.text, c.created_at AS ts FROM chat_messages c
         JOIN users u ON u.id = c.user_id WHERE c.match_id = $1 ORDER BY c.id DESC LIMIT $2`, [matchId, limit]);
      return rows.reverse();
    },

    // --- summaries -----------------------------------------------------------
    async saveSummary(matchId: string, s: Summary) {
      await db.query(
        `INSERT INTO innings_summaries (match_id, game, innings, headline, highlights, source) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT DO NOTHING`, [matchId, s.game, s.innings, s.headline, JSON.stringify(s.highlights), s.source]);
    },
    async summaries(matchId: string): Promise<Summary[]> {
      const { rows } = await db.query<Summary>(
        'SELECT game, innings, headline, highlights, source FROM innings_summaries WHERE match_id = $1 ORDER BY game DESC, innings DESC LIMIT 2', [matchId]);
      return rows;
    },

    async setting(key: string, create: () => string): Promise<string> {
      await db.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, create()]);
      return (await db.query<{ value: string }>('SELECT value FROM settings WHERE key = $1', [key])).rows[0].value;
    },
  };
}
export type Store = ReturnType<typeof createStore>;
export type { OverRef };
