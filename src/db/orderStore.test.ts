import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import type { OrderRecord } from '../agent/orders.js';
import { createTestDb } from './client.js';
import { parseOrders } from './domain.js';
import { saveOrders } from './orderStore.js';
import { orderItems, orders, products } from './schema.js';

/** One order, two items — the first carries product details, the second does not. */
function record(): OrderRecord {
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

describe('createTestDb', () => {
  it('migrates the schema so all three tables are queryable', async () => {
    const db = await createTestDb();
    expect(await db.select().from(orders)).toEqual([]);
    expect(await db.select().from(orderItems)).toEqual([]);
    expect(await db.select().from(products)).toEqual([]);
  });
});

describe('saveOrders', () => {
  it('is idempotent and reconciles a changed order', async () => {
    const db = await createTestDb();

    const summary = await saveOrders(db, parseOrders([record()]));
    expect(summary).toEqual({ orders: 1, items: 2, products: 1 });

    const counts = async () => ({
      orders: (await db.select().from(orders)).length,
      items: (await db.select().from(orderItems)).length,
      products: (await db.select().from(products)).length,
    });
    expect(await counts()).toEqual({ orders: 1, items: 2, products: 1 });

    // Re-persisting the same scrape must not accumulate rows.
    await saveOrders(db, parseOrders([record()]));
    expect(await counts()).toEqual({ orders: 1, items: 2, products: 1 });

    // A changed order (one line removed, the other repriced) reconciles.
    const mutated = record();
    mutated.items = [{ ...mutated.items[0], price: '$5.00' }];
    await saveOrders(db, parseOrders([mutated]));
    expect(await counts()).toEqual({ orders: 1, items: 1, products: 1 });

    const [milk] = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.productId, '123456'));
    expect(milk.priceCents).toBe(500);
  });

  it('round-trips money as minor units and currency, and nutrition as JSON', async () => {
    const db = await createTestDb();
    await saveOrders(db, parseOrders([record()]));

    const [order] = await db.select().from(orders);
    expect(order.totalCents).toBe(17679);
    expect(order.currency).toBe('USD');

    const [milk] = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.productId, '123456'));
    expect({ amountCents: milk.priceCents, currency: order.currency }).toEqual({
      amountCents: 342,
      currency: 'USD',
    });

    const [product] = await db.select().from(products);
    expect(product.nutrition).toEqual({ nutrients: [{ name: 'Calories', amount: '150' }] });
  });
});
