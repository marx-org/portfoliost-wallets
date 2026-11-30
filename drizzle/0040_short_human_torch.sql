CREATE TABLE "portfolios"."watchlist_item_labels" (
	"item_id" uuid NOT NULL,
	"label_id" uuid NOT NULL,
	CONSTRAINT "watchlist_item_labels_item_id_label_id_pk" PRIMARY KEY("item_id","label_id")
);
--> statement-breakpoint
CREATE TABLE "portfolios"."watchlist_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"watchlist_id" uuid NOT NULL,
	"symbol" text NOT NULL,
	"name" text,
	"asset_type" text,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "portfolios"."watchlists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "portfolios"."watchlist_item_labels" ADD CONSTRAINT "watchlist_item_labels_item_id_watchlist_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "portfolios"."watchlist_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolios"."watchlist_item_labels" ADD CONSTRAINT "watchlist_item_labels_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "portfolios"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolios"."watchlist_items" ADD CONSTRAINT "watchlist_items_watchlist_id_watchlists_id_fk" FOREIGN KEY ("watchlist_id") REFERENCES "portfolios"."watchlists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_watchlist_item_labels_label" ON "portfolios"."watchlist_item_labels" USING btree ("label_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_watchlist_items_watchlist_symbol" ON "portfolios"."watchlist_items" USING btree ("watchlist_id","symbol");--> statement-breakpoint
CREATE INDEX "idx_watchlist_items_watchlist" ON "portfolios"."watchlist_items" USING btree ("watchlist_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_watchlists_user_name" ON "portfolios"."watchlists" USING btree ("user_id","name");--> statement-breakpoint
CREATE INDEX "idx_watchlists_user" ON "portfolios"."watchlists" USING btree ("user_id");