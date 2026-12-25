import { fetchJson as defaultFetchJson } from './httpClient.js';

const RESEND_URL = 'https://api.resend.com/emails';

// Sends plain-text email through Resend. Returns null until both a key and a
// sender address are set, and callers say so instead of pretending to send.
export function createMailer({ apiKey = null, from = null, fetchJson = defaultFetchJson, timeoutMs } = {}) {
  if (!apiKey || !from) return null;
  return {
    async send({ to, subject, text }) {
      await fetchJson(RESEND_URL, {
        method: 'POST',
        timeoutMs,
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, text })
      });
    }
  };
}
