/**
 * Persist domain orders into SQLite, idempotently.
 *
 * The scrape always returns the whole window, so a persist must converge rather
 * than accumulate: `orders` and `products` are upserted by their natural keys,
 * and each order's `order_items` are deleted and re-inserted inside one
 * transaction, so a changed or removed line reconciles instead of duplicating.
 * Money is written as integer minor units with the order's single currency.
 */
import { eq } from 'drizzle-orm';
import type { Db } from './client.js';
import type { Order } from './domain.js';
import { orderItems, orders, products } from './schema.js';

/** Counts from one persist run: orders written, item lines written, unique products upserted. */
export interface SaveSummary {
  orders: number;
  items: number;
  products: number;
}

/**
 * Idempotently persist the given orders and their items and products.
 *
 * @param db - The migrated database handle
 * @param toSave - The domain orders to persist
 * @returns Counts of orders, item lines, and unique products written
 */
export async function saveOrders(db: Db, toSave: Order[]): Promise<SaveSummary> {
  let items = 0;
  const productIds = new Set<string>();

  for (const order of toSave) {
    await db.transaction(async (tx) => {
      const seen = new Set<string>();
      for (const item of order.items) {
        const product = item.product;
        if (!product || seen.has(product.productId)) continue;
        seen.add(product.productId);
        const values = {
          productId: product.productId,
          productUrl: product.productUrl,
          name: product.name,
          brand: product.brand,
          size: product.size,
          description: product.description,
          ingredients: product.ingredients,
          allergens: product.allergens,
          nutrition: product.nutrition,
          updatedAt: new Date(),
        };
        const { productId, ...set } = values;
        await tx.insert(products).values(values).onConflictDoUpdate({ target: products.productId, set });
        productIds.add(product.productId);
      }

      const currency = order.total?.currency ?? order.items.find((i) => i.price)?.price?.currency;
      const values = {
        detailUrl: order.detailUrl,
        orderId: order.orderId,
        date: order.date,
        orderedAt: order.orderedAt,
        status: order.status,
        totalCents: order.total?.amountCents,
        currency,
        itemCount: order.itemCount,
        fulfillment: order.fulfillment,
        scrapedAt: new Date(),
      };
      const { detailUrl, ...set } = values;
      await tx.insert(orders).values(values).onConflictDoUpdate({ target: orders.detailUrl, set });

      await tx.delete(orderItems).where(eq(orderItems.orderDetailUrl, order.detailUrl));
      for (const item of order.items) {
        await tx.insert(orderItems).values({
          orderDetailUrl: order.detailUrl,
          productUrl: item.productUrl,
          productId: item.productId,
          name: item.name,
          quantity: item.quantity,
          priceCents: item.price?.amountCents,
        });
        items += 1;
      }
    });
  }

  return { orders: toSave.length, items, products: productIds.size };
}
