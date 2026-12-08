import { Order } from './order.entity';

/**
 * Nickname as it may appear on public pages: hidden behind a mask,
 * or "Anonymous" when the client opted out. Single source of truth —
 * every public listing must use this.
 */
export function publicClientName(order: Pick<Order, 'clientName' | 'isAnonymous'>): string {
  if (order.isAnonymous) return 'Anonymous';
  const trimmed = (order.clientName ?? '').trim();
  if (trimmed.length <= 4) {
    return trimmed ? `${trimmed.slice(0, 1)}***` : '';
  }
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-1)}`;
}
