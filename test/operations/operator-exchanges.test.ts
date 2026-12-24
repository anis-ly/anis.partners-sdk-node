import { describe, expect, it } from 'vitest';
import { AnisApiError, IdempotencyConflictError } from '../../src/errors/anis-api-error.js';
import { MalformedResponseError } from '../../src/errors/malformed-response-error.js';
import { signedFetchDouble } from '../support/signed-fetch.js';
import { clientFor, collect } from './product-test-support.js';

const exchangeId = '7d4e1a90-5b2c-4e7f-8a13-0c9d6e2b4f81';
const transferId = 'e7c2a9d4-1b3f-4a85-9c60-8d2e4f7b1a93';
const requestId = '3f0a5c1e-8d27-4b96-9e42-71c5d8a6b013';
const key = '11111111-1111-4111-8111-111111111111';
const lyd = (amount: string) => ({ amount, currency: 'LYD' });
const exchange = {
  exchangeId,
  number: 4021,
  status: 'refundAwaitingApproval',
  transfer: { id: transferId, title: 'Demo transfer' },
  payout: { amount: '250.000', currency: { name: 'USD' } },
  price: lyd('1310.000'),
  extraFee: lyd('0.000'),
  commission: lyd('10.000'),
  total: lyd('1320.000'),
  location: { id: '4b9e1a52-6c3d-4e07-8f21-9a0b1c2d3e4f' },
  recipient: [
    { key: 'account', value: 'demo-account' },
    { key: 'nickname', value: '' },
  ],
  requestedAt: '2030-01-01T10:00:00Z',
  refundedPayout: '0.000',
  refundRequests: [
    {
      requestId,
      type: 'full',
      reason: 'The order cannot be delivered',
      status: 'rejected',
      requestedAt: '2030-01-02T08:30:00Z',
      decidedAt: '2030-01-02T09:00:00Z',
      rejectionReason: 'Already on its way',
    },
  ],
};
const full = { type: 'full', reason: 'The order cannot be delivered' } as const;
const accepted = JSON.stringify({ exchangeId, requestId, exchangeStatus: 'refundAwaitingApproval' });

describe('operator exchanges', () => {
  it('sends every filter and keeps them on the next page', async () => {
    let page = 0;
    const fake = await signedFetchDouble(() => ({
      body: JSON.stringify({ items: [exchange], nextCursor: page++ === 0 ? 'n+1/=' : null }),
    }));
    const seen = await collect(
      clientFor(fake.fetcher).operatorExchanges.getOperatorExchanges({
        transferId,
        status: 'refundAwaitingApproval',
        from: new Date('2030-01-01T00:00:00Z'),
        to: new Date('2030-01-08T00:00:00Z'),
        pageSize: 100,
      }),
    );
    expect(seen).toHaveLength(2);
    const [first, second] = fake.requests.map((request) => request.url);
    expect(first?.pathname).toBe('/v1/operator/exchanges');
    expect(Object.fromEntries(first?.searchParams ?? [])).toEqual({
      transferId,
      status: 'refundAwaitingApproval',
      from: '2030-01-01T00:00:00.000Z',
      to: '2030-01-08T00:00:00.000Z',
      pageSize: '100',
    });
    expect(second?.searchParams.get('cursor')).toBe('n+1/=');
    expect(second?.searchParams.get('transferId')).toBe(transferId);
  });

  it('reads one exchange with an empty optional value and the decision on its refund', async () => {
    const fake = await signedFetchDouble(() => ({ body: JSON.stringify(exchange) }));
    const read = await clientFor(fake.fetcher).operatorExchanges.get(exchangeId);
    expect(read.total.amount).toBe('1320.000');
    expect(read.recipient.map((entry) => entry.value)).toEqual(['demo-account', '']);
    expect(read.refundRequests[0]).toMatchObject({
      requestId,
      status: 'rejected',
      rejectionReason: 'Already on its way',
    });
    expect(read).not.toHaveProperty('completedAt');
  });

  it('keeps an exchange whose state is newer than this SDK', async () => {
    const fake = await signedFetchDouble(() => ({
      body: JSON.stringify({ ...exchange, status: 'aStateFromTheFuture' }),
    }));
    expect((await clientFor(fake.fetcher).operatorExchanges.get(exchangeId)).status).toBe('unknown');
  });

  it('refuses an answer about another exchange', async () => {
    const fake = await signedFetchDouble(() => ({ body: JSON.stringify(exchange) }));
    await expect(clientFor(fake.fetcher).operatorExchanges.get(transferId)).rejects.toBeInstanceOf(
      MalformedResponseError,
    );
  });

  it('asks for a full refund once, under the saved key and without an amount', async () => {
    const fake = await signedFetchDouble(() => ({ status: 202, body: accepted }));
    expect(await clientFor(fake.fetcher).operatorExchanges.requestRefund(exchangeId, key, full)).toEqual({
      exchangeId,
      requestId,
      exchangeStatus: 'refundAwaitingApproval',
    });
    const sent = fake.requests[0];
    expect(sent?.url.pathname).toBe(`/v1/operator/exchanges/${exchangeId}/refund-requests`);
    expect(new Headers(sent?.init.headers).get('Idempotency-Key')).toBe(key);
    expect(new Headers(sent?.init.headers).get('Signature-Input')).toContain('"idempotency-key"');
    expect(new TextDecoder().decode(sent?.body)).toBe('{"type":"full","reason":"The order cannot be delivered"}');
  });

  it('sends the amount of a partial refund as written', async () => {
    const fake = await signedFetchDouble(() => ({ status: 202, body: accepted }));
    await clientFor(fake.fetcher).operatorExchanges.requestRefund(exchangeId, key, {
      type: 'partial',
      refundedPayout: '12.500',
      reason: 'r',
    });
    expect(new TextDecoder().decode(fake.requests[0]?.body)).toBe(
      '{"type":"partial","refundedPayout":"12.500","reason":"r"}',
    );
  });

  it.each([
    [409, 'refund_request_pending', AnisApiError],
    [409, 'refund_not_allowed', AnisApiError],
    [409, 'idempotency_conflict', IdempotencyConflictError],
    [503, 'dependency_unavailable', AnisApiError],
  ] as const)('throws the typed refusal %s %s and never resends', async (status, code, type) => {
    const fake = await signedFetchDouble(() => ({
      status,
      body: JSON.stringify({ type: 'about:blank', title: 't', status, code }),
    }));
    const refusal: unknown = await clientFor(fake.fetcher)
      .operatorExchanges.requestRefund(exchangeId, key, full)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(type);
    expect((refusal as AnisApiError).code).toBe(code);
    expect(fake.requests).toHaveLength(1);
  });

  it('refuses a refund answer that is not the published acknowledgement', async () => {
    const fake = await signedFetchDouble(() => ({ status: 200, body: accepted }));
    await expect(clientFor(fake.fetcher).operatorExchanges.requestRefund(exchangeId, key, full)).rejects.toBeInstanceOf(
      MalformedResponseError,
    );
  });
});
