// Helpers locais dos testes de F06 (não altera test/helpers.ts).
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';
import { query } from '../../src/db.js';
import type { GatewayResult, PaymentGateway } from '../../src/gateway/simulated.js';

export const KEY = 'catraca-parceiro-2026';
export const CARD_0001 = '4000000000000001';
export const CARD_0003 = '4000000000000003';
export const CARD_0004 = '4000000000000004';
export const JSON_CT = 'application/json; charset=utf-8';

/**
 * Gateway controlado pelo teste (regra 12 do AGENTS.md: sem premissa de ordem baseada em tempo).
 * `0001` é aprovado na hora; o cartão lento (`slowLast4`) devolve uma promessa RETIDA, que só resolve
 * (com `slowResult`) quando o teste chama `release()`. `heldCount` diz quantas autorizações lentas já
 * começaram e estão retidas, para o teste esperar (waitFor) que a autorização lenta está em andamento.
 * Qualquer outro final é recusado na hora.
 */
export class ControlledGateway implements PaymentGateway {
  private held: Array<() => void> = [];

  constructor(
    private readonly slowLast4: string,
    private readonly slowResult: GatewayResult,
  ) {}

  get heldCount(): number {
    return this.held.length;
  }

  authorize(cardLast4: string): Promise<GatewayResult> {
    if (cardLast4 === this.slowLast4) {
      return new Promise((resolve) => {
        this.held.push(() => resolve(this.slowResult));
      });
    }
    return Promise.resolve(cardLast4 === '0001' ? 'approved' : 'declined');
  }

  /** Libera todas as respostas lentas retidas; devolve quantas foram liberadas. */
  release(): number {
    const pending = this.held;
    this.held = [];
    for (const resolve of pending) resolve();
    return pending.length;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Espera `check()` devolver true (polling a cada 10 ms) ou lança após `timeoutMs`. */
export async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const until = performance.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (performance.now() > until) throw new Error('waitFor: tempo esgotado');
    await sleep(10);
  }
}

export function apiGet(app: FastifyInstance, url: string, key: string | null = KEY): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'GET', url, headers: key === null ? {} : { 'x-api-key': key } });
}

/** POST de compra com corpo JSON (objeto é serializado; string vai como está). */
export function apiBuy(
  app: FastifyInstance,
  eventId: string,
  body: unknown,
  opts: { key?: string | null; contentType?: string | null } = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  const key = opts.key === undefined ? KEY : opts.key;
  if (key !== null) headers['x-api-key'] = key;
  const ct = opts.contentType === undefined ? 'application/json' : opts.contentType;
  if (ct !== null) headers['content-type'] = ct;
  return app.inject({
    method: 'POST',
    url: `/api/partner/events/${eventId}/purchases`,
    headers,
    payload: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

export function validBody(email = 'parceiro@example.com', cardNumber = CARD_0001): { buyerEmail: string; cardNumber: string } {
  return { buyerEmail: email, cardNumber };
}

/** Status, Content-Type JSON e corpo exatamente igual (inclusive a ordem das chaves). */
export function expectJson(res: LightMyRequestResponse, status: number, body: unknown): void {
  expect({ status: res.statusCode, body: res.body }).toEqual({ status, body: JSON.stringify(body) });
  expect(res.headers['content-type']).toBe(JSON_CT);
}

export async function ticketCount(eventId?: string): Promise<number> {
  const r = eventId
    ? await query<{ n: number }>('SELECT count(*)::int AS n FROM tickets WHERE event_id = $1', [eventId])
    : await query<{ n: number }>('SELECT count(*)::int AS n FROM tickets');
  return r.rows[0].n;
}
