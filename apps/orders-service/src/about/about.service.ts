import { Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { BaseMaterial, Order, OrderStatus, publicClientName, SubmarinePart } from '@ff14/entities';

export interface AboutStats {
  generatedAt: string;
  tracking: {
    firstOrderAt: string | null;
    lastOrderAt: string | null;
    lastFulfilledAt: string | null;
  };
  orders: {
    total: number;
    byStatus: Record<OrderStatus, number>;
    active: number;
    fulfilled: number;
    uniqueClients: number;
    revenue: number;
    discountsGiven: number;
  };
  crafting: {
    fulfilledParts: number;
    activeParts: number;
    allTimeParts: number;
  };
  precrafts: {
    worth: number;
  };
  recentlyCompleted: Array<{
    clientName: string;
    items: Array<{ partName: string; quantity: number }>;
    subtotal: number;
    total: number;
    fulfilledAt: string;
  }>;
  fulfillmentTime: {
    orderCount: number;
    p25Ms: number;
    medianMs: number;
    p75Ms: number;
    p90Ms: number;
    avgMs: number;
  } | null;
  topParts: Array<{ name: string; quantity: number }>;
}

@Injectable()
export class AboutService {
  private static readonly CRAFTABLE_PART_TYPES = new Set(['bow', 'bridge', 'hull', 'stern']);

  private static readonly STATUSES: OrderStatus[] = [
    'pending',
    'confirmed',
    'in_progress',
    'finished',
    'fulfilled',
    'cancelled',
  ];

  constructor(
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectDataSource()
    private readonly ds: DataSource,
  ) {}

  /** Continuous percentile (same interpolation as Postgres percentile_cont). */
  private percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = (sorted.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  }

  async getStats(): Promise<AboutStats> {
    // Only the columns the aggregation below reads — orders carry raw pasted
    // order text in raw_text/contact_info/notes we never use.
    const [orders, materials, parts] = await Promise.all([
      this.orderRepo.find({
        select: ['status', 'createdAt', 'updatedAt', 'total', 'subtotal', 'discountAmt', 'clientName', 'isAnonymous'],
      }),
      this.ds.getRepository(BaseMaterial).find({ select: ['name', 'currentStock', 'myPrice'] }),
      this.ds.getRepository(SubmarinePart).find({ select: ['name'] }),
    ]);
    const partNames = new Set(parts.map((p) => p.name.toLowerCase()));

    const byStatus = Object.fromEntries(
      AboutService.STATUSES.map((s) => [s, 0]),
    ) as Record<OrderStatus, number>;

    let firstOrderAt: Date | null = null;
    let lastOrderAt: Date | null = null;
    let lastFulfilledAt: Date | null = null;

    let fulfilledOrders = 0;
    let activeOrders = 0;
    let revenue = 0;
    let discountsGiven = 0;

    let fulfilledParts = 0;
    let activeParts = 0;
    let allTimeParts = 0;

    const clients = new Set<string>();
    const partQuantity = new Map<string, number>();
    const fulfillmentDurations: number[] = [];
    const recentFulfilled: Order[] = [];

    const isCraftable = (partType: string | null | undefined): boolean =>
      AboutService.CRAFTABLE_PART_TYPES.has((partType ?? '').toLowerCase());

    for (const order of orders) {
      for (const status of AboutService.STATUSES) {
        if (order.status === status) byStatus[status]++;
      }

      if (!firstOrderAt || order.createdAt < firstOrderAt) firstOrderAt = order.createdAt;
      if (!lastOrderAt || order.createdAt > lastOrderAt) lastOrderAt = order.createdAt;

      // Distinct non-anonymous clients across all real (non-cancelled) orders
      if (order.status !== 'cancelled' && !order.isAnonymous && order.clientName?.trim()) {
        clients.add(order.clientName.trim().toLowerCase());
      }

      const isActive =
        order.status === 'confirmed' ||
        order.status === 'in_progress' ||
        order.status === 'finished';

      if (isActive) activeOrders++;

      if (order.status === 'fulfilled') {
        fulfilledOrders++;
        revenue += order.total;
        discountsGiven += order.discountAmt;
        fulfillmentDurations.push(order.updatedAt.getTime() - order.createdAt.getTime());
        if (!lastFulfilledAt || order.updatedAt > lastFulfilledAt) {
          lastFulfilledAt = order.updatedAt;
        }
        recentFulfilled.push(order);
      }

      // Cancelled orders never happened — excluded from every crafting figure
      if (order.status === 'cancelled') continue;

      for (const item of order.items ?? []) {
        if (!isCraftable(item.partType)) continue;
        allTimeParts += item.quantity;
        if (isActive) activeParts += item.quantity;
        if (order.status === 'fulfilled') {
          fulfilledParts += item.quantity;
          partQuantity.set(
            item.partName,
            (partQuantity.get(item.partName) ?? 0) + item.quantity,
          );
        }
      }
    }

    // Raw pre-craft stock only: finished submarine parts are excluded, and we
    // value at my prices only — universalis market prices bug out to insane
    // numbers and would discredit the public page.
    let worth = 0;
    for (const mat of materials) {
      if (mat.currentStock <= 0) continue;
      if (partNames.has(mat.name.trim().toLowerCase())) continue;
      worth += mat.currentStock * (mat.myPrice ?? 0);
    }

    // 9 = a clean 3x3 grid on the About page (3 columns shown collapsed)
    const recentlyCompleted = [...recentFulfilled]
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, 9)
      .map((o) => ({
        clientName: publicClientName(o),
        items: (o.items ?? []).map((i) => ({ partName: i.partName, quantity: i.quantity })),
        subtotal: o.subtotal,
        total: o.total,
        fulfilledAt: o.updatedAt.toISOString(),
      }));

    const topParts = [...partQuantity.entries()]
      .map(([name, quantity]) => ({ name, quantity }))
      .sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name))
      .slice(0, 5);

    // How long past orders took from creation to handover
    let fulfillmentTime: AboutStats['fulfillmentTime'] = null;
    if (fulfillmentDurations.length > 0) {
      const sorted = [...fulfillmentDurations].sort((a, b) => a - b);
      fulfillmentTime = {
        orderCount: sorted.length,
        p25Ms: Math.round(this.percentile(sorted, 0.25)),
        medianMs: Math.round(this.percentile(sorted, 0.5)),
        p75Ms: Math.round(this.percentile(sorted, 0.75)),
        p90Ms: Math.round(this.percentile(sorted, 0.9)),
        avgMs: Math.round(
          sorted.reduce((sum, d) => sum + d, 0) / sorted.length,
        ),
      };
    }

    return {
      generatedAt: new Date().toISOString(),
      tracking: {
        firstOrderAt: firstOrderAt?.toISOString() ?? null,
        lastOrderAt: lastOrderAt?.toISOString() ?? null,
        lastFulfilledAt: lastFulfilledAt?.toISOString() ?? null,
      },
      orders: {
        total: orders.length - byStatus.cancelled,
        byStatus,
        active: activeOrders,
        fulfilled: fulfilledOrders,
        uniqueClients: clients.size,
        revenue,
        discountsGiven,
      },
      crafting: {
        fulfilledParts,
        activeParts,
        allTimeParts,
      },
      precrafts: { worth: Math.round(worth) },
      recentlyCompleted,
      fulfillmentTime,
      topParts,
    };
  }
}
