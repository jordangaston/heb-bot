/**
 * Domain schemas for persisted orders, defined with zod as the source of truth,
 * plus the mapping that turns the raw scrape (`OrderRecord[]`, with printed
 * money and dates) into validated domain objects.
 *
 * Money becomes `Money` (integer minor units + ISO-4217 currency), the printed
 * `date` yields a best-effort `orderedAt` while the raw `date` is retained, and
 * each item's scraped `details` is lifted into a `Product`. `parseOrders`
 * validates every order with `OrderSchema` so a malformed record throws before
 * it can reach the database (mirroring the codebase's validate-before-trust
 * stance in `normalizeIngredients` / `selectProduct`).
 */
import { z } from 'zod';
import type { OrderRecord, OrderItem as ScrapedItem, ProductDetails } from '../agent/orders.js';
import { productIdFromUrl } from '../agent/productCache.js';
import { parseOrderDate } from '../parseOrderDate.js';

export const MoneySchema = z.object({
  amountCents: z.number().int(),
  currency: z.string().length(3),
});

export const NutrientSchema = z.object({
  name: z.string(),
  amount: z.string().optional(),
  dailyValue: z.string().optional(),
});

export const NutritionSchema = z.object({
  servingSize: z.string().optional(),
  servingsPerContainer: z.string().optional(),
  nutrients: z.array(NutrientSchema),
});

export const ProductSchema = z.object({
  productId: z.string(),
  productUrl: z.string().url(),
  name: z.string().optional(),
  brand: z.string().optional(),
  size: z.string().optional(),
  description: z.string().optional(),
  ingredients: z.string().optional(),
  allergens: z.string().optional(),
  nutrition: NutritionSchema.optional(),
});

export const OrderItemSchema = z.object({
  productUrl: z.string().url(),
  productId: z.string().optional(),
  name: z.string().optional(),
  quantity: z.number().optional(),
  price: MoneySchema.optional(),
  product: ProductSchema.optional(),
});

export const OrderSchema = z.object({
  detailUrl: z.string().url(),
  orderId: z.string().optional(),
  date: z.string().optional(),
  orderedAt: z.date().optional(),
  status: z.string().optional(),
  total: MoneySchema.optional(),
  itemCount: z.number().int().optional(),
  fulfillment: z.string().optional(),
  items: z.array(OrderItemSchema),
});

export type Money = z.infer<typeof MoneySchema>;
export type Nutrition = z.infer<typeof NutritionSchema>;
export type Product = z.infer<typeof ProductSchema>;
export type OrderItem = z.infer<typeof OrderItemSchema>;
export type Order = z.infer<typeof OrderSchema>;

/** Matches a printed dollar amount, e.g. the "$1,234.50" of a total. */
const MONEY = /\$\s*([\d,]+(?:\.\d{1,2})?)/;

/**
 * Parse a printed dollar amount into `Money`. The leading `$` fixes the
 * currency as USD (H-E-B is US-only). Returns `undefined` — never a zeroed
 * amount — when no dollar figure is present, so absent money stays absent.
 *
 * @param raw - The printed amount (e.g. "$176.79"), or null/undefined
 * @returns The amount in integer cents with currency, or `undefined`
 */
export function parseMoney(raw: string | null | undefined): Money | undefined {
  if (!raw) return undefined;
  const match = raw.match(MONEY);
  if (!match) return undefined;
  const value = Number(match[1].replace(/,/g, ''));
  if (Number.isNaN(value)) return undefined;
  return { amountCents: Math.round(value * 100), currency: 'USD' };
}

/**
 * Map a scraped `ProductDetails` (plus its item's URL and name) into a `Product`.
 * The product name is not on the product page — it comes from the order line.
 */
function toProduct(details: ProductDetails, productUrl: string, name: string | undefined): Product {
  return {
    productId: details.productId,
    productUrl,
    name,
    brand: details.brand,
    size: details.size,
    description: details.description,
    ingredients: details.ingredients,
    allergens: details.allergens,
    nutrition: details.nutrition,
  };
}

/** Map one scraped order line into a domain `OrderItem`. */
function toItem(scraped: ScrapedItem): OrderItem {
  return {
    productUrl: scraped.productUrl,
    productId: productIdFromUrl(scraped.productUrl),
    name: scraped.name,
    quantity: scraped.quantity,
    price: parseMoney(scraped.price),
    product: scraped.details ? toProduct(scraped.details, scraped.productUrl, scraped.name) : undefined,
  };
}

/**
 * Map scraped orders into validated domain `Order`s. Each order is checked
 * against `OrderSchema`; a record that violates it throws rather than persisting
 * bad data.
 *
 * @param records - The raw scraped orders
 * @returns The validated domain orders
 * @throws If any record fails `OrderSchema` validation
 */
export function parseOrders(records: OrderRecord[]): Order[] {
  return records.map((record) =>
    OrderSchema.parse({
      detailUrl: record.detailUrl,
      orderId: record.orderId,
      date: record.date,
      orderedAt: parseOrderDate(record.date),
      status: record.status,
      total: parseMoney(record.total),
      itemCount: record.itemCount,
      fulfillment: record.fulfillment,
      items: record.items.map(toItem),
    }),
  );
}
