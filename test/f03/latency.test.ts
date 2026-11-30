import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pool, query } from '../../src/db.js';
import { createDispatcher, enqueuePayment, type Dispatcher } from '../../src/gateway/dispatcher.js';
import { SimulatedGateway, type GatewayResult, type PaymentGateway } from '../../src/gateway/simulated.js';
import { createEvent, createUser, insertTicket, resetDb } from '../helpers.js';
import { waitFor } from './_support.js';

/**
 * Envolve o gateway real e observa as chamadas de `authorize` no processo do teste:
 * quantas estão em andamento ao mesmo tempo (`current`/`max`) e quando cada uma começou e
 * terminou, sempre com `performance.now()` (relógio monotônico).
 */
class ObservedGateway implements PaymentGateway {
  current = 0;
  max = 0;
  starts: number[] = [];
  ends: number[] = [];

  constructor(private readonly inner: PaymentGateway) {}

  reset(): void {
    this.current = 0;
    this.max = 0;
    this.starts = [];
    this.ends = [];
  }

  async authorize(cardLast4: string): Promise<GatewayResult> {
    this.starts.push(performance.now());
    this.current++;
    this.max = Math.max(this.max, this.current);
    try {
      return await this.inner.authorize(cardLast4);
    } finally {
      this.current--;
      this.ends.push(performance.now());
    }
  }
}

let d: Dispatcher | null = null;

describe('F03 latência e concorrência', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(async () => {
    if (d) await d.stop();
    d = null;
  });

  it(
    '5 pagamentos 0001 confirmados em até 5 s, 10 rodadas em escala 1',
    async () => {
      const org = await createUser({ role: 'organizer' });
      // Escala 1 e polling de 250 ms, SEM kick(): pior caso de latência do dispatcher.
      // Regra 12 do AGENTS.md: toda duração é medida com performance.now() no processo do teste.
      // Os timestamps do banco (requested_at/started_at/completed_at) seguem o relógio de parede,
      // que salta em VMs (Docker Desktop), e por isso não entram em nenhuma asserção de tempo.
      // A concorrência é provada por contagem: as 5 autorizações ficam em andamento ao mesmo tempo.
      const gw = new ObservedGateway(new SimulatedGateway({ scale: 1 }));
      d = createDispatcher({ gateway: gw, pollMs: 250 });
      d.start();

      for (let round = 1; round <= 10; round++) {
        const ev = await createEvent({ organizerId: org.id, capacity: 5 });
        const ids: string[] = [];
        for (let i = 0; i < 5; i++) ids.push((await insertTicket({ eventId: ev.id })).id);

        gw.reset();
        const t0 = performance.now();
        await Promise.all(ids.map((id) => enqueuePayment(pool, id, '0001')));
        await waitFor(async () => {
          const r = await query<{ n: number }>(
            `SELECT count(*)::int AS n FROM tickets WHERE id = ANY($1) AND status = 'confirmed'`,
            [ids],
          );
          return r.rows[0].n === 5;
        }, 6000, 10);
        const elapsed = performance.now() - t0;
        expect(elapsed, `rodada ${round}: ${Math.round(elapsed)} ms`).toBeLessThanOrEqual(5000);

        const p = await query<{ done: boolean }>(
          `SELECT state = 'done' AS done FROM payments WHERE ticket_id = ANY($1)`,
          [ids],
        );
        expect(p.rowCount).toBe(5);
        for (const row of p.rows) expect(row.done).toBe(true);

        // Concorrência por contagem: as 5 autorizações estiveram em andamento ao mesmo tempo.
        expect(gw.starts, `rodada ${round}: autorizações iniciadas`).toHaveLength(5);
        expect(gw.ends, `rodada ${round}: autorizações concluídas`).toHaveLength(5);
        expect(gw.max, `rodada ${round}: máximo simultâneo`).toBe(5);

        // Coleta por polling de 250 ms: a 1ª autorização começa em ≤ 1 s depois de t0.
        const firstStart = Math.min(...gw.starts);
        const pickup = firstStart - t0;
        expect(pickup, `rodada ${round}: coleta ${Math.round(pickup)} ms`).toBeLessThanOrEqual(1000);

        // Em série, 5 × 2–3 s levariam ≥ 10 s; < 4 s (= 2 × o atraso mínimo de 2 s) só é possível em paralelo.
        const window = Math.max(...gw.ends) - firstStart;
        expect(window, `rodada ${round}: janela ${Math.round(window)} ms`).toBeLessThan(4000);
      }
    },
    120_000,
  );
});
