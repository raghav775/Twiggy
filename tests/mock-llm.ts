import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Json, Loose } from './helpers.js';

/** One answer from the stand-in. No status means a normal 200 completion. */
export interface Answer {
  text?: string;
  calls?: [name: string, args: Json | string, extra?: Json][];
  finish?: string;
  status?: number;
  headers?: Record<string, string>;
  /** Sent as it is, instead of a completion. */
  body?: unknown;
  usage?: Json;
  /** Never answers, or drops the connection. */
  hang?: boolean;
  drop?: boolean;
}

/**
 * A stand-in for a provider's HTTP API, on a real socket. Everything tested against it is a MOCKED
 * provider test: it shows how the code reacts to an answer, and says nothing about any model.
 */
export async function mockLlm(answers: Answer[] = []) {
  const seen: { path: string; headers: IncomingHttpHeaders; body: Loose }[] = [];
  let n = 0;
  const http = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      seen.push({ path: req.url!, headers: req.headers, body: JSON.parse(raw) });
      const a = answers.shift() ?? { text: 'Done.' };
      if (a.hang) return;
      if (a.drop) return void req.socket.destroy();
      const body = a.body ?? {
        choices: [
          {
            message: {
              role: 'assistant',
              content: a.text ?? null,
              ...(a.calls
                ? {
                    tool_calls: a.calls.map(([name, args, extra]) => ({
                      ...extra,
                      id: `c${++n}`,
                      type: 'function',
                      function: {
                        name,
                        arguments: typeof args === 'string' ? args : JSON.stringify(args),
                      },
                    })),
                  }
                : {}),
            },
            finish_reason: a.finish ?? (a.calls ? 'tool_calls' : 'stop'),
          },
        ],
        usage: a.usage ?? { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      };
      res.writeHead(a.status ?? 200, { 'content-type': 'application/json', ...a.headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    answers,
    seen,
    close: () => {
      http.closeAllConnections();
      return new Promise((ok) => http.close(ok));
    },
  };
}
export type MockLlm = Awaited<ReturnType<typeof mockLlm>>;
