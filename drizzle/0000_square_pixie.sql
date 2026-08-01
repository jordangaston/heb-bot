CREATE TABLE `order_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_detail_url` text NOT NULL,
	`product_url` text NOT NULL,
	`product_id` text,
	`name` text,
	`quantity` real,
	`price_cents` integer,
	FOREIGN KEY (`order_detail_url`) REFERENCES `orders`(`detail_url`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`product_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_order_items_order` ON `order_items` (`order_detail_url`);--> statement-breakpoint
CREATE TABLE `orders` (
	`detail_url` text PRIMARY KEY NOT NULL,
	`order_id` text,
	`date` text,
	`ordered_at` integer,
	`status` text,
	`total_cents` integer,
	`currency` text,
	`item_count` integer,
	`fulfillment` text,
	`scraped_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `products` (
	`product_id` text PRIMARY KEY NOT NULL,
	`product_url` text NOT NULL,
	`name` text,
	`brand` text,
	`size` text,
	`description` text,
	`ingredients` text,
	`allergens` text,
	`nutrition` text,
	`updated_at` integer NOT NULL
);
