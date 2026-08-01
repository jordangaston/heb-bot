/**
 * Drizzle schema for persisted H-E-B order history.
 *
 * Three tables mirror the scrape's levels: `products` (reference data, one row
 * per unique product), `orders` (one row per order, keyed by its detail URL),
 * and `order_items` (one line per order). Money is stored as integer minor
 * units (`*_cents`) with the order's single `currency`; only `nutrition` is a
 * JSON blob — `ingredients`/`allergens` are freeform text as printed.
 */
import { sqliteTable, integer, text, real, index } from 'drizzle-orm/sqlite-core';

export const products = sqliteTable('products', {
  productId: text('product_id').primaryKey(),
  productUrl: text('product_url').notNull(),
  name: text('name'),
  brand: text('brand'),
  size: text('size'),
  description: text('description'),
  ingredients: text('ingredients'),
  allergens: text('allergens'),
  nutrition: text('nutrition', { mode: 'json' }),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

export const orders = sqliteTable('orders', {
  detailUrl: text('detail_url').primaryKey(),
  orderId: text('order_id'),
  date: text('date'),
  orderedAt: integer('ordered_at', { mode: 'timestamp' }),
  status: text('status'),
  totalCents: integer('total_cents'),
  currency: text('currency'),
  itemCount: integer('item_count'),
  fulfillment: text('fulfillment'),
  scrapedAt: integer('scraped_at', { mode: 'timestamp' }).notNull(),
});

export const orderItems = sqliteTable(
  'order_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    orderDetailUrl: text('order_detail_url')
      .notNull()
      .references(() => orders.detailUrl),
    productUrl: text('product_url').notNull(),
    // Known from the item's URL even for products we never enriched, so it is a
    // plain column, not an enforced FK to the (enrichment-only) products table.
    productId: text('product_id'),
    name: text('name'),
    quantity: real('quantity'),
    priceCents: integer('price_cents'),
  },
  (t) => ({
    byOrder: index('idx_order_items_order').on(t.orderDetailUrl),
  }),
);
