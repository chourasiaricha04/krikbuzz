import * as webpush from 'web-push';
import type { Ball } from '../shared/cricket.ts';
import type { Store } from './store.ts';
import { ApiError } from './errors.ts';

// The server posts to whatever endpoint a browser registers, so only real push services are accepted.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];

export async function createPush(store: Store) {
  const keys = JSON.parse(await store.setting('vapid', () => JSON.stringify(webpush.generateVAPIDKeys())));
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', keys.publicKey, keys.privateKey);
  return {
    publicKey: keys.publicKey as string,
    async subscribe(matchId: string, s: { endpoint: string; keys: { p256dh: string; auth: string } }) {
      const url = new URL(s.endpoint);
      if (url.protocol !== 'https:' || !PUSH_HOSTS.some((h) => h.test(url.hostname))) throw new ApiError(400, 'invalid_endpoint', 'That is not a browser push address.');
      await store.db.query(
        `INSERT INTO push_subscriptions (endpoint, match_id, p256dh, auth) VALUES ($1,$2,$3,$4)
         ON CONFLICT (endpoint) DO UPDATE SET match_id = $2, p256dh = $3, auth = $4`, [s.endpoint, matchId, s.keys.p256dh, s.keys.auth]);
    },
    async unsubscribe(endpoint: string) { await store.db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]); },
    async wicket(ball: Ball) {
      const { rows } = await store.db.query('SELECT * FROM push_subscriptions WHERE match_id = $1', [ball.matchId]);
      const body = JSON.stringify({
        title: `Wicket! ${ball.wicket!.playerOut} is out`,
        body: `${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets} after ${ball.score.overs} overs`,
        tag: `wicket-${ball.matchId}`, url: `/?match=${ball.matchId}`,
      });
      for (let i = 0; i < rows.length; i += 100) {
        await Promise.all(rows.slice(i, i + 100).map((r) => webpush
          .sendNotification({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }, body, { TTL: 60, timeout: 5000 })
          .catch((e) => (e.statusCode === 404 || e.statusCode === 410 ? store.db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [r.endpoint]) : undefined))));
      }
    },
  };
}
export type Push = Awaited<ReturnType<typeof createPush>>;
