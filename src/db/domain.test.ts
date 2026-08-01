import { describe, it, expect } from 'vitest';
import type { OrderRecord } from '../agent/orders.js';
import { parseMoney, parseOrders } from './domain.js';

describe('parseMoney', () => {
  it('parses dollar amounts to integer cents with USD', () => {
    expect(parseMoney('$176.79')).toEqual({ amountCents: 17679, currency: 'USD' });
    expect(parseMoney('$3.42')).toEqual({ amountCents: 342, currency: 'USD' });
    expect(parseMoney('$1,234.50')).toEqual({ amountCents: 123450, currency: 'USD' });
  });

  it('returns undefined for absent or non-monetary input (never zero)', () => {
    expect(parseMoney('')).toBeUndefined();
    expect(parseMoney(undefined)).toBeUndefined();
    expect(parseMoney('free')).toBeUndefined();
  });
});

/** One order, two items — the first carries product details, the second does not. */
function fixture(): OrderRecord {
  return {
    detailUrl: 'https://www.heb.com/my-account/order/123',
    orderId: '123',
    date: 'Jul 22, 2026, 3:30–4:00pm',
    status: 'Picked up',
    total: '$176.79',
    itemCount: 2,
    fulfillment: 'Curbside at Parmer and Mopac H-E-B',
    items: [
      {
        productUrl: 'https://www.heb.com/product-detail/milk/123456',
        name: 'H-E-B Milk',
        quantity: 1,
        price: '$3.42',
        details: {
          productId: '123456',
          brand: 'H-E-B',
          size: '1 gal',
          ingredients: 'Milk',
          nutrition: { nutrients: [{ name: 'Calories', amount: '150' }] },
        },
      },
      {
        productUrl: 'https://www.heb.com/product-detail/eggs/789012',
        name: 'Eggs',
        quantity: 2,
        price: '$4.00',
      },
    ],
  };
}

describe('parseOrders', () => {
  it('maps a scraped order into a validated domain order', () => {
    const [order] = parseOrders([fixture()]);

    expect(order.total).toEqual({ amountCents: 17679, currency: 'USD' });
    expect(order.orderedAt).toBeInstanceOf(Date);
    expect(order.orderedAt?.getFullYear()).toBe(2026);
    expect(order.date).toBe('Jul 22, 2026, 3:30–4:00pm'); // raw retained

    expect(order.items[0].productId).toBe('123456');
    expect(order.items[0].price).toEqual({ amountCents: 342, currency: 'USD' });
    expect(order.items[0].product?.name).toBe('H-E-B Milk');
    expect(order.items[0].product?.nutrition?.nutrients[0].name).toBe('Calories');

    expect(order.items[1].productId).toBe('789012');
    expect(order.items[1].product).toBeUndefined();
    expect(order.items[1].price).toEqual({ amountCents: 400, currency: 'USD' });
  });

  it('throws when a record fails schema validation', () => {
    const bad = { ...fixture(), detailUrl: 'not-a-url' };
    expect(() => parseOrders([bad])).toThrow();
  });
});
