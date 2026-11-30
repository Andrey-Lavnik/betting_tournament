import http from 'k6/http';
import { check } from 'k6';
import { Rate } from 'k6/metrics';

// Threshold p(99)<20 is 20 milliseconds. RATE=5000 is the design target; lower it for a local smoke run.
const errors = new Rate('leaderboard_errors');
const baseUrl = __ENV.BASE_URL || 'http://localhost:3000';
const playerId = __ENV.PLAYER_ID || '00000000-0000-4000-8000-000000000001';

export const options = {
  scenarios: {
    leaderboard: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE || 5000),
      timeUnit: '1s',
      duration: __ENV.DURATION || '60s',
      preAllocatedVUs: Number(__ENV.PREALLOCATED_VUS || 500),
      maxVUs: Number(__ENV.MAX_VUS || 5000),
    },
  },
  thresholds: {
    http_req_duration: ['p(99)<20'],
    leaderboard_errors: ['rate<0.001'],
  },
};

export default function () {
  const response = http.get(`${baseUrl}/leaderboard`, {
    headers: { 'X-Player-Id': playerId },
    tags: { endpoint: 'leaderboard' },
  });
  const ok = check(response, {
    'status is 200': (r) => r.status === 200,
    'leaderboard response includes top and me': (r) => {
      try {
        const body = r.json();
        return Array.isArray(body.top) && Object.hasOwn(body, 'me') && Object.hasOwn(body, 'asOf');
      } catch { return false; }
    },
  });
  errors.add(!ok);
}
