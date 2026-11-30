import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDispatcher, type Dispatcher } from '../../src/gateway/dispatcher.js';
import { buildApp } from '../../src/server.js';
import { createEvent, createUser, resetDb } from '../helpers.js';
import { apiBuy, apiGet, CARD_0001, CARD_0004, ControlledGateway, validBody, waitFor } from './_support.js';

type TicketBody = { ticketId: string; code: string; eventId: string; status: string; checkedIn: boolean };

describe('F06 resultado do gateway pela API (gateway controlado pelo teste)', () => {
  let app: FastifyInstance;
  let org: string;
  let d: Dispatcher | null = null;

  beforeAll(async () => {
    app = await buildApp({ startDispatcher: false });
    await app.ready();
  });

  beforeEach(async () => {
    await resetDb();
    org = (await createUser({ role: 'organizer' })).id;
  });

  afterEach(async () => {
    await d?.stop();
    d = null;
  });

  afterAll(async () => {
    await app.close();
  });

  async function ticket(id: string): Promise<TicketBody> {
    const res = await apiGet(app, `/api/partner/tickets/${id}`);
    expect(res.statusCode).toBe(200);
    return res.json<TicketBody>();
  }

  async function seats(eventId: string): Promise<number | undefined> {
    const list = (await apiGet(app, '/api/partner/events')).json<Array<{ id: string; availableSeats: number }>>();
    return list.find((e) => e.id === eventId)?.availableSeats;
  }

  it('C-F06-11 0001 fica confirmed e 0004 fica pending e depois declined liberando a vaga', async () => {
    // O singleton fica parado (kick() é no-op); este dispatcher de teste pega os pagamentos por polling.
    // Gateway CONTROLADO pelo teste (regra 12, emenda pós-devolutiva): com o gateway simulado escalado,
    // "0004 ainda pending depois que 0001 confirmou" dependia de uma folga de ~260 ms entre os atrasos,
    // que some numa máquina carregada. Aqui 0001 é aprovado na hora e a recusa de 0004 fica retida até
    // o teste chamar release(): a ordem é imposta pelo teste, não pelo relógio.
    const gw = new ControlledGateway('0004', 'declined');
    d = createDispatcher({ gateway: gw, pollMs: 20 });
    const ev = await createEvent({ organizerId: org, capacity: 5 });
    expect(await seats(ev.id)).toBe(5);

    const ok = await apiBuy(app, ev.id, validBody('ok@example.com', CARD_0001));
    const slow = await apiBuy(app, ev.id, validBody('lenta@example.com', CARD_0004));
    expect([ok.statusCode, slow.statusCode]).toEqual([202, 202]);
    const okId = ok.json<{ ticketId: string }>().ticketId;
    const slowId = slow.json<{ ticketId: string }>().ticketId;
    expect((await ticket(okId)).status).toBe('pending');
    expect((await ticket(slowId)).status).toBe('pending');
    expect(await seats(ev.id)).toBe(3);

    d.start();
    await waitFor(async () => (await ticket(okId)).status === 'confirmed');
    // A autorização de 0004 já começou e a resposta está retida.
    await waitFor(async () => gw.heldCount === 1);
    // 0001 confirmado continua ocupando; 0004 ainda pendente (resposta retida) também ocupa.
    expect(await ticket(slowId)).toEqual({
      ticketId: slowId,
      code: slow.json<{ code: string }>().code,
      eventId: ev.id,
      status: 'pending',
      checkedIn: false,
    });
    expect(await seats(ev.id)).toBe(3);

    // Só agora a recusa de 0004 chega ao dispatcher.
    expect(gw.release()).toBe(1);
    await waitFor(async () => (await ticket(slowId)).status !== 'pending');
    expect((await ticket(slowId)).status).toBe('declined');
    expect((await ticket(okId)).status).toBe('confirmed');
    // Recusado libera a vaga: só o confirmado ocupa.
    expect(await seats(ev.id)).toBe(4);
  });
});
