import http from 'k6/http';
import { check } from 'k6';

const sessions = JSON.parse(__ENV.SEAT_QUERIES_JSON || '[]');
if (!__ENV.BASE_URL || !sessions.length) throw new Error('Provide BASE_URL and SEAT_QUERIES_JSON.');

export const options = {
  scenarios: {
    seat_lookup: {
      executor: 'constant-arrival-rate',
      rate: 2000,
      timeUnit: '1s',
      duration: '30s',
      preAllocatedVUs: 400,
      maxVUs: 1000,
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<=250'],
    http_req_failed: ['rate<0.01'],
    dropped_iterations: ['count==0'],
    checks: ['rate>0.99'],
  },
};

export default function () {
  const { exam, cookie } = sessions[(__VU + __ITER) % sessions.length];
  const response = http.get(`${__ENV.BASE_URL}/api/student/exams/${encodeURIComponent(exam)}`,
    { headers: { Cookie: cookie }, tags: { name: 'published-seat-lookup' } });
  check(response, { 'published seat returned': (result) => result.status === 200 && !!result.json('seat.room') });
}
