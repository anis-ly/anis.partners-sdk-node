import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AnisPartnersClient } from '../../src/client.js';
import { AnisApiError, InsufficientBalanceError } from '../../src/errors/anis-api-error.js';
import { bulkOrderTotal, type CreateBulkOrderRequest } from '../../src/models/orders.js';
import { Money } from '../../src/models/money.js';
import { KeyedSigner } from '../../src/signing/keyed-signer.js';
import { signedFetchDouble } from '../support/signed-fetch.js';

const walletId = '2f1c8a94-6d37-4e52-b8a1-0c9e5d3f7b26';
const operationId = '9b2e4f17-3c6a-4d58-b0e1-7a5c8d2f6b34';
const invoiceId = 'c1a7e2d9-5b64-4f18-9e03-2d7a6c4b8f51';
const google = '8d4b1e73-9a25-4c60-8f37-6b2e9d5a1c48';
const itunes = '5e7c2a91-4f38-4d06-9b1a-8c3d6e0f2b57';
const signer = new KeyedSigner({ sign: () => Promise.resolve(new Uint8Array(64)) }, operationId);
const line = (cardId: string, quantity: number, price: string, currency = 'LYD') => ({
  cardId,
  quantity,
  expectedUnitPrice: Money.of(price, currency),
});
const lines = [line(google, 2, '10.500'), line(itunes, 1, '22.000')];
const order: CreateBulkOrderRequest = {
  lines,
  expectedTotal: bulkOrderTotal(lines),
  externalReference: 'DEMO-000001',
};
const clientFor = (fetcher: typeof globalThis.fetch) =>
  AnisPartnersClient.create({ options: { authority: 'https://partners.example' }, signer, fetch: fetcher });
const vectorBody = (
  JSON.parse(
    readFileSync(new URL('../vectors/response/RS-011-bulk-order-201-created.json', import.meta.url), 'utf8'),
  ) as { response: { bodyUtf8: string } }
).response.bodyUtf8;

describe('bulk orders', () => {
  it('sends the lines exactly as the request vector writes them', async () => {
    const sent: { url: string; body: string }[] = [];
    const client = clientFor(async (input, init) => {
      const request = new Request(input, init);
      sent.push({ url: request.url, body: await request.text() });
      throw new Error('stop here');
    });

    await client.orders.createBulk(walletId, operationId, order);

    const vector = JSON.parse(
      readFileSync(new URL('../vectors/request/RQ-10-bulk-order-mutation.json', import.meta.url), 'utf8'),
    ) as Record<string, unknown>;
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`https://partners.example/v1/wallets/${walletId}/bulk-orders`);
    expect(JSON.stringify(vector)).toContain(JSON.stringify(sent[0]?.body).slice(1, -1));
  });

  it.each([
    ['createBulk', 201],
    ['resumeBulk', 200],
  ] as const)('%s completes with one invoice, its lines and every code', async (call, status) => {
    const fake = await signedFetchDouble(() => ({ status, body: vectorBody }));

    const result = await clientFor(fake.fetcher).orders[call](walletId, operationId, order);

    if (result.kind !== 'completed') throw new Error(result.kind);
    expect(result.order).toMatchObject({
      invoiceId,
      lines: [
        { cardId: google, quantity: 2 },
        { cardId: itunes, quantity: 1 },
      ],
    });
    expect(result.order.lines?.map((entry) => entry.total?.amount)).toEqual(['21.000', '22.000']);
    expect(result.order).not.toHaveProperty('cardId');
    expect(result.credentials.map((credential) => credential.card?.id)).toEqual([google, google, itunes]);
  });

  it('keeps the invoice and lines on a replay, without codes', async () => {
    const fake = await signedFetchDouble(() => ({
      status: 201,
      headers: { 'Idempotency-Replayed': 'true' },
      body: JSON.stringify({ operationId, status: 'completed', invoiceId, lines: [{ cardId: google, quantity: 2 }] }),
    }));

    const result = await clientFor(fake.fetcher).orders.resumeBulk(walletId, operationId, order);

    expect(result).toMatchObject({ kind: 'replayed', order: { invoiceId, lines: [{ cardId: google, quantity: 2 }] } });
  });

  it('names every card that caused a refusal with its own code', async () => {
    const fake = await signedFetchDouble(() => ({
      status: 409,
      body: JSON.stringify({
        status: 409,
        code: 'card_unavailable',
        extensions: {
          lines: [
            { cardId: google, code: 'card_unavailable' },
            { cardId: itunes, code: 'a_code_from_the_future' },
          ],
        },
      }),
    }));

    const result = await clientFor(fake.fetcher).orders.createBulk(walletId, operationId, order);

    if (result.kind !== 'notPlaced') throw new Error(result.kind);
    expect(result.refusal.refusedLines).toEqual([
      { cardId: google, code: 'card_unavailable', rawCode: 'card_unavailable' },
      { cardId: itunes, code: 'unknown', rawCode: 'a_code_from_the_future' },
    ]);
  });

  it.each([
    undefined,
    null,
    7,
    { lines: 'none' },
    { lines: [1, null, { cardId: 'x', code: 'y' }, { cardId: google }] },
  ])('keeps the refusal when its extensions name no readable card: %j', (extensions) => {
    expect(new AnisApiError({ status: 409, code: 'insufficient_balance', extensions }, 409).refusedLines).toEqual([]);
    expect(new InsufficientBalanceError({ status: 409, code: 'insufficient_balance' }, 409).refusedLines).toEqual([]);
  });

  it('leaves the outcome unknown when Anis is unavailable', async () => {
    const fake = await signedFetchDouble(() => ({
      status: 503,
      body: '{"status":503,"code":"dependency_unavailable"}',
    }));

    expect(await clientFor(fake.fetcher).orders.createBulk(walletId, operationId, order)).toMatchObject({
      kind: 'unknown',
    });
  });

  const of = (...chosen: ReturnType<typeof line>[]): CreateBulkOrderRequest => ({
    lines: chosen,
    expectedTotal: Money.of('1.000', 'LYD'),
  });
  const many = Array.from({ length: 21 }, (_, index) =>
    line(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, 1, '1.000'),
  );
  it.each<[string, CreateBulkOrderRequest]>([
    ['no lines', of()],
    ['21 lines', { lines: many, expectedTotal: bulkOrderTotal(many) }],
    [
      '101 cards',
      { ...of(line(google, 100, '1.000'), line(itunes, 1, '1.000')), expectedTotal: Money.of('101.000', 'LYD') },
    ],
    ['a zero quantity', of(line(google, 0, '1.000'), line(itunes, 1, '1.000'))],
    ['a zero price', of(line(google, 1, '0.000'), line(itunes, 1, '1.000'))],
    [
      'one card twice',
      {
        ...of(line(google, 1, '1.000'), line(google.toUpperCase(), 1, '1.000')),
        expectedTotal: Money.of('2.000', 'LYD'),
      },
    ],
    ['two currencies', of(line(google, 1, '1.000'), line(itunes, 1, '1.000', 'USD'))],
    ['an invalid card id', of(line('card', 1, '1.000'))],
    ['a wrong total', { ...order, expectedTotal: Money.of('43.001', 'LYD') }],
  ])('refuses %s before sending', async (_, mistake) => {
    let requests = 0;
    const client = clientFor(() => {
      requests += 1;
      return Promise.reject(new Error('must not send'));
    });

    await expect(client.orders.createBulk(walletId, operationId, mistake)).rejects.toBeInstanceOf(Error);
    expect(requests).toBe(0);
  });

  it('adds lines up exactly and refuses an empty list', () => {
    expect(bulkOrderTotal([line(google, 3, '0.001'), line(itunes, 1, '0.007')]).amount).toBe('0.010');
    expect(() => bulkOrderTotal([])).toThrow(RangeError);
  });
});
