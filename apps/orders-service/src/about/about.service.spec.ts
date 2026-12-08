import { AboutService } from './about.service';
import { BaseMaterial, Order, OrderItem, SubmarinePart } from '@ff14/entities';

describe('AboutService — getStats', () => {
  const buildSvc = (
    orders: Order[],
    materials: BaseMaterial[] = [],
    parts: Partial<SubmarinePart>[] = [],
  ): AboutService => {
    const orderRepo = { find: jest.fn().mockResolvedValue(orders) };
    const ds = {
      getRepository: jest.fn((entity) => ({
        find: jest.fn().mockResolvedValue(entity === SubmarinePart ? parts : materials),
      })),
    };
    return new AboutService(orderRepo as any, ds as any);
  };

  const order = (data: Partial<Order>, items: Partial<OrderItem>[] = []): Order =>
    ({
      status: 'pending',
      clientName: '',
      isAnonymous: false,
      discountAmt: 0,
      subtotal: 0,
      total: 0,
      createdAt: new Date('2025-01-01T00:00:00Z'),
      updatedAt: new Date('2025-01-02T00:00:00Z'),
      items: items.map((i) => i as OrderItem),
      ...data,
    }) as Order;

  const item = (data: Partial<OrderItem>): Partial<OrderItem> => ({
    partName: 'Shark Hull',
    partType: 'hull',
    quantity: 1,
    buildName: null,
    ...data,
  });

  const material = (data: Partial<BaseMaterial>): BaseMaterial =>
    ({
      currentStock: 0,
      marketPrice: null,
      myPrice: null,
      npcPrice: null,
      ...data,
    }) as BaseMaterial;

  it('sums fulfilled figures and revenue, skipping cancelled orders', async () => {
    const svc = buildSvc([
      order(
        {
          status: 'fulfilled',
          clientName: 'Alice',
          total: 5000,
          discountAmt: 250,
          createdAt: new Date('2025-03-01T00:00:00Z'),
          updatedAt: new Date('2025-03-05T00:00:00Z'),
        },
        [item({ partType: 'hull', quantity: 2 }), item({ partType: 'bow', quantity: 2 })],
      ),
      order({ status: 'cancelled' }, [item({ partType: 'hull', quantity: 50 })]),
    ]);

    const stats = await svc.getStats();

    expect(stats.orders.fulfilled).toBe(1);
    expect(stats.orders.total).toBe(1);
    expect(stats.orders.revenue).toBe(5000);
    expect(stats.orders.discountsGiven).toBe(250);
    expect(stats.orders.uniqueClients).toBe(1);
    expect(stats.crafting.fulfilledParts).toBe(4);
    expect(stats.crafting.allTimeParts).toBe(4);
    expect(stats.orders.byStatus.cancelled).toBe(1);
  });

  it('ignores non-craftable items in part counts', async () => {
    const svc = buildSvc([
      order({ status: 'fulfilled' }, [
        item({ partType: 'hull', quantity: 3 }),
        item({ partName: 'Rank 2 Materials', partType: 'Materials', quantity: 7 }),
      ]),
    ]);

    const stats = await svc.getStats();

    expect(stats.crafting.fulfilledParts).toBe(3);
  });

  it('counts active order parts separately from all-time parts', async () => {
    const svc = buildSvc([
      order({ status: 'in_progress' }, [item({ partType: 'stern', quantity: 5 })]),
      order({ status: 'finished' }, [item({ partType: 'bridge', quantity: 2 })]),
      order({ status: 'pending' }, [item({ partType: 'hull', quantity: 3 })]),
    ]);

    const stats = await svc.getStats();

    expect(stats.crafting.activeParts).toBe(7);
    expect(stats.crafting.allTimeParts).toBe(10);
    expect(stats.crafting.fulfilledParts).toBe(0);
    expect(stats.orders.active).toBe(2);
  });

  it('deduplicates clients case-insensitively and skips anonymous ones', async () => {
    const svc = buildSvc([
      order({ status: 'fulfilled', clientName: 'Alice' }),
      order({ status: 'fulfilled', clientName: '  alice ' }),
      order({ status: 'fulfilled', clientName: 'Bob' }),
      order({ status: 'fulfilled', clientName: '', isAnonymous: true }),
    ]);

    const stats = await svc.getStats();

    expect(stats.orders.uniqueClients).toBe(2);
  });

  it('tracks the first and last order dates across all statuses', async () => {
    const svc = buildSvc([
      order({ status: 'fulfilled', createdAt: new Date('2025-05-01T00:00:00Z') }),
      order({ status: 'cancelled', createdAt: new Date('2024-01-15T00:00:00Z') }),
      order({ status: 'pending', createdAt: new Date('2025-08-20T00:00:00Z') }),
    ]);

    const stats = await svc.getStats();

    expect(stats.tracking.firstOrderAt).toBe('2024-01-15T00:00:00.000Z');
    expect(stats.tracking.lastOrderAt).toBe('2025-08-20T00:00:00.000Z');
  });

  it('ranks the top fulfilled parts by crafted quantity', async () => {
    const svc = buildSvc([
      order({ status: 'fulfilled' }, [
        item({ partName: 'Shark Hull', partType: 'hull', quantity: 2 }),
        item({ partName: 'Shark Stern', partType: 'stern', quantity: 1 }),
      ]),
      order({ status: 'fulfilled' }, [
        item({ partName: 'Shark Hull', partType: 'hull', quantity: 4 }),
      ]),
      order({ status: 'in_progress' }, [
        item({ partName: 'Syldra Bow', partType: 'bow', quantity: 99 }),
      ]),
    ]);

    const stats = await svc.getStats();

    expect(stats.topParts).toEqual([
      { name: 'Shark Hull', quantity: 6 },
      { name: 'Shark Stern', quantity: 1 },
    ]);
  });

  it('values pre-crafts at my price only, excluding submarine parts', async () => {
    const svc = buildSvc(
      [],
      [
        material({ name: 'Steel Plate', currentStock: 10, marketPrice: 100, myPrice: 60 }),
        // no myPrice — universalis/npc prices must not leak into the worth
        material({ name: 'Copper Wire', currentStock: 5, marketPrice: 40 }),
        material({ name: 'Shark Hull', currentStock: 8, myPrice: 99999 }),
        material({ name: 'Unpriced Plate', currentStock: 0, myPrice: 123 }),
      ],
      [{ name: 'Shark Hull' }],
    );

    const stats = await svc.getStats();

    // 10*60 only — part stock and market-price fallback are ignored
    expect(stats.precrafts.worth).toBe(600);
  });

  it('lists up to 9 most recently fulfilled orders with masked names', async () => {
    // day 13 is discounted (subtotal > total), the rest are not
    const mkFulfilled = (day: number, name: string, anonymous = false): Order =>
      order(
        {
          status: 'fulfilled',
          clientName: name,
          isAnonymous: anonymous,
          subtotal: 1000 + day + (anonymous ? 100 : 0),
          total: 1000 + day,
          updatedAt: new Date(`2025-03-${String(day).padStart(2, '0')}T00:00:00Z`),
        },
        [item({ partName: 'Shark Hull', partType: 'hull', quantity: 2 })],
      );

    const svc = buildSvc([
      ...Array.from({ length: 12 }, (_, i) => mkFulfilled(i + 1, 'Charlie')),
      mkFulfilled(13, '', true),
    ]);

    const stats = await svc.getStats();

    expect(stats.recentlyCompleted).toHaveLength(9);
    // sorted by fulfilled date desc: day 13 first, days 1-4 cut off
    expect(stats.recentlyCompleted[0]).toEqual({
      clientName: 'Anonymous',
      items: [{ partName: 'Shark Hull', quantity: 2 }],
      subtotal: 1113,
      total: 1013,
      fulfilledAt: '2025-03-13T00:00:00.000Z',
    });
    expect(stats.recentlyCompleted[1]).toEqual({
      clientName: 'Ch***e',
      items: [{ partName: 'Shark Hull', quantity: 2 }],
      subtotal: 1012,
      total: 1012,
      fulfilledAt: '2025-03-12T00:00:00.000Z',
    });
    expect(stats.recentlyCompleted[8].fulfilledAt).toBe('2025-03-05T00:00:00.000Z');
  });

  it('shows "Anonymous" for anonymous orders in recently completed', async () => {
    const svc = buildSvc([
      order({
        status: 'fulfilled',
        clientName: 'Hidden',
        isAnonymous: true,
        updatedAt: new Date('2025-03-01T00:00:00Z'),
      }),
      order({ status: 'in_progress', updatedAt: new Date('2025-04-01T00:00:00Z') }),
    ]);

    const stats = await svc.getStats();

    expect(stats.recentlyCompleted).toHaveLength(1);
    expect(stats.recentlyCompleted[0].clientName).toBe('Anonymous');
  });

  it('computes fulfillment time percentiles from creation to handover', async () => {
    const base = Date.parse('2025-01-01T00:00:00Z');
    const mk = (durationMs: number, status = 'fulfilled'): Order =>
      order({
        status: status as Order['status'],
        createdAt: new Date(base),
        updatedAt: new Date(base + durationMs),
      });

    const svc = buildSvc([
      mk(100),
      mk(400),
      mk(200),
      mk(300),
      mk(9999, 'in_progress'),
      mk(8888, 'cancelled'),
    ]);

    const stats = await svc.getStats();

    expect(stats.fulfillmentTime).toEqual({
      orderCount: 4,
      p25Ms: 175,
      medianMs: 250,
      p75Ms: 325,
      p90Ms: 370,
      avgMs: 250,
    });
  });

  it('handles an empty database without errors', async () => {
    const svc = buildSvc([]);

    const stats = await svc.getStats();

    expect(stats.tracking.firstOrderAt).toBeNull();
    expect(stats.orders.fulfilled).toBe(0);
    expect(stats.crafting.fulfilledParts).toBe(0);
    expect(stats.precrafts.worth).toBe(0);
    expect(stats.fulfillmentTime).toBeNull();
    expect(stats.topParts).toEqual([]);
  });
});
