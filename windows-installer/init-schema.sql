-- ============================================================================
-- Arka POS Enterprise — PostgreSQL Schema Initialization (17 Tables)
-- ============================================================================

CREATE TABLE IF NOT EXISTS "settings" (
  "id" serial PRIMARY KEY,
  "restaurant_name" text NOT NULL DEFAULT '',
  "phone" text NOT NULL DEFAULT '',
  "address" text NOT NULL DEFAULT '',
  "website" text NOT NULL DEFAULT '',
  "instagram" text NOT NULL DEFAULT '',
  "telegram" text NOT NULL DEFAULT '',
  "logo_url" text NOT NULL DEFAULT '',
  "tax_enabled" boolean NOT NULL DEFAULT false,
  "tax_percentage" double precision NOT NULL DEFAULT 9,
  "require_customer_phone" boolean NOT NULL DEFAULT false,
  "currency_unit" text NOT NULL DEFAULT 'rial',
  "self_service_price_per_person" bigint NOT NULL DEFAULT 0,
  "self_service_title" text NOT NULL DEFAULT '',
  "default_soda_price" bigint NOT NULL DEFAULT 0,
  "default_dough_price" bigint NOT NULL DEFAULT 0,
  "default_water_price" bigint NOT NULL DEFAULT 0,
  "default_delster_price" bigint NOT NULL DEFAULT 0,
  "quick_beverages" jsonb,
  "default_invoice_mode" text NOT NULL DEFAULT 'self_service',
  "lock_self_service_mode" boolean NOT NULL DEFAULT true,
  "auto_print_receipt" boolean DEFAULT false,
  "printer_name" text,
  "printer_paper_width" text,
  "terminal_role" text,
  "central_server_address" text,
  "auto_backup_enabled" boolean NOT NULL DEFAULT false,
  "auto_backup_interval_hours" integer NOT NULL DEFAULT 1,
  "telegram_bot_token" text NOT NULL DEFAULT '',
  "telegram_chat_id" text NOT NULL DEFAULT '',
  "bale_bot_token" text NOT NULL DEFAULT '',
  "bale_chat_id" text NOT NULL DEFAULT '',
  "last_auto_backup_at" text,
  "last_auto_backup_status" text,
  "is_raw_initialized" boolean NOT NULL DEFAULT false,
  "require_login_on_start" boolean NOT NULL DEFAULT true,
  "auto_backup_before_update" boolean NOT NULL DEFAULT true,
  "hide_cost_price_from_kitchen" boolean NOT NULL DEFAULT false,
  "central_license_info" jsonb,
  "quick_beverages_currency_synced" boolean DEFAULT true,
  "is_default_seed" boolean DEFAULT false,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "app_users" (
  "id" serial PRIMARY KEY,
  "username" text NOT NULL UNIQUE,
  "full_name" text NOT NULL,
  "pin" text NOT NULL,
  "role_label" text NOT NULL,
  "is_admin" boolean NOT NULL DEFAULT false,
  "permissions" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "is_active" boolean NOT NULL DEFAULT true,
  "is_default_seed" boolean DEFAULT false,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "categories" (
  "id" serial PRIMARY KEY,
  "name" text NOT NULL,
  "is_default_seed" boolean DEFAULT false,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "menu_items" (
  "id" serial PRIMARY KEY,
  "category_id" integer NOT NULL,
  "name" text NOT NULL,
  "price" bigint NOT NULL DEFAULT 0,
  "is_active" boolean NOT NULL DEFAULT true,
  "image" text,
  "is_quick_beverage" boolean DEFAULT false,
  "is_default_seed" boolean DEFAULT false,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "customers" (
  "id" serial PRIMARY KEY,
  "phone" text NOT NULL,
  "name" text NOT NULL,
  "subscription_code" text NOT NULL DEFAULT '',
  "address" text NOT NULL DEFAULT '',
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "orders" (
  "id" serial PRIMARY KEY,
  "invoice_number" integer NOT NULL UNIQUE,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "customer_phone" text NOT NULL DEFAULT '',
  "customer_name" text,
  "customer_subscription_code" text,
  "customer_address" text,
  "items" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "subtotal" bigint NOT NULL DEFAULT 0,
  "discount_type" text NOT NULL DEFAULT 'none',
  "discount_value" bigint NOT NULL DEFAULT 0,
  "tax_enabled" boolean NOT NULL DEFAULT false,
  "tax_percentage" double precision NOT NULL DEFAULT 0,
  "tax_amount" bigint NOT NULL DEFAULT 0,
  "total" bigint NOT NULL DEFAULT 0,
  "status" text NOT NULL DEFAULT 'paid',
  "invoice_mode" text DEFAULT 'self_service',
  "self_service_guests" integer,
  "self_service_half_price_guests" integer,
  "self_service_unit_price" bigint,
  "self_service_half_price_unit_price" bigint,
  "self_service_drink_note" text,
  "payment_method" text,
  "bank_id" integer,
  "bank_name" text,
  "cash_amount" bigint,
  "card_amount" bigint,
  "person_id" integer,
  "cogs_amount" bigint,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "accounts" (
  "id" serial PRIMARY KEY,
  "code" text NOT NULL UNIQUE,
  "name" text NOT NULL,
  "type" text NOT NULL,
  "is_system" boolean NOT NULL DEFAULT false,
  "description" text,
  "is_default_seed" boolean DEFAULT false,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "bank_accounts" (
  "id" serial PRIMARY KEY,
  "bank_name" text NOT NULL,
  "account_number" text NOT NULL DEFAULT '',
  "card_number" text NOT NULL DEFAULT '',
  "iban" text NOT NULL DEFAULT '',
  "pos_terminal_id" text NOT NULL DEFAULT '',
  "has_pos" boolean NOT NULL DEFAULT false,
  "has_cheque_book" boolean NOT NULL DEFAULT false,
  "cheque_book_series" text,
  "cheque_book_pages" integer,
  "initial_balance" bigint NOT NULL DEFAULT 0,
  "current_balance" bigint NOT NULL DEFAULT 0,
  "is_default_pos" boolean NOT NULL DEFAULT false,
  "is_active" boolean NOT NULL DEFAULT true,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "persons" (
  "id" serial PRIMARY KEY,
  "name" text NOT NULL,
  "role" text NOT NULL,
  "phone" text NOT NULL DEFAULT '',
  "code" text NOT NULL DEFAULT '',
  "address" text NOT NULL DEFAULT '',
  "description" text NOT NULL DEFAULT '',
  "initial_balance" bigint NOT NULL DEFAULT 0,
  "monthly_salary" bigint,
  "employment_start_date" timestamp,
  "accrue_current_month_immediately" boolean,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "journal_vouchers" (
  "id" serial PRIMARY KEY,
  "voucher_number" integer NOT NULL UNIQUE,
  "date" timestamp NOT NULL DEFAULT now(),
  "description" text NOT NULL DEFAULT '',
  "type" text NOT NULL,
  "reference_id" integer,
  "salary_period_key" text,
  "bank_id" integer,
  "bank_name" text,
  "lines" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "total_amount" bigint NOT NULL DEFAULT 0,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "cheques" (
  "id" serial PRIMARY KEY,
  "cheque_number" text NOT NULL,
  "type" text NOT NULL,
  "amount" bigint NOT NULL DEFAULT 0,
  "issue_date" timestamp NOT NULL DEFAULT now(),
  "due_date" timestamp NOT NULL DEFAULT now(),
  "bank_id" integer,
  "bank_name" text NOT NULL DEFAULT '',
  "person_id" integer,
  "person_name" text NOT NULL DEFAULT '',
  "description" text NOT NULL DEFAULT '',
  "status" text NOT NULL DEFAULT 'pending',
  "cleared_at" timestamp,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "raw_materials" (
  "id" serial PRIMARY KEY,
  "name" text NOT NULL,
  "unit" text NOT NULL,
  "units_per_package" double precision,
  "current_qty" double precision NOT NULL DEFAULT 0,
  "min_qty" double precision NOT NULL DEFAULT 0,
  "avg_cost" bigint NOT NULL DEFAULT 0,
  "last_purchase_price" bigint NOT NULL DEFAULT 0,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "inventory_transactions" (
  "id" serial PRIMARY KEY,
  "material_id" integer NOT NULL,
  "material_name" text NOT NULL DEFAULT '',
  "unit" text NOT NULL DEFAULT '',
  "date" timestamp NOT NULL DEFAULT now(),
  "type" text NOT NULL,
  "quantity" double precision NOT NULL DEFAULT 0,
  "unit_price" bigint NOT NULL DEFAULT 0,
  "total_price" bigint NOT NULL DEFAULT 0,
  "balance_qty_after" double precision NOT NULL DEFAULT 0,
  "balance_value_after" bigint NOT NULL DEFAULT 0,
  "person_id" integer,
  "person_name" text,
  "payment_method" text,
  "bank_name" text,
  "description" text NOT NULL DEFAULT '',
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "production_recipes" (
  "id" serial PRIMARY KEY,
  "menu_item_id" integer NOT NULL,
  "menu_item_name" text NOT NULL DEFAULT '',
  "ingredients" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "labor_cost" bigint NOT NULL DEFAULT 0,
  "overhead_cost" bigint NOT NULL DEFAULT 0,
  "packaging_cost" bigint NOT NULL DEFAULT 0,
  "notes" text,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "kitchen_productions" (
  "id" serial PRIMARY KEY,
  "batch_number" integer NOT NULL UNIQUE,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "shift_label" text NOT NULL DEFAULT '',
  "chef_name" text NOT NULL DEFAULT '',
  "items" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "material_consumptions" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "total_portions" integer NOT NULL DEFAULT 0,
  "total_materials_cost" bigint NOT NULL DEFAULT 0,
  "total_labor_and_overhead_cost" bigint NOT NULL DEFAULT 0,
  "total_batch_cost" bigint NOT NULL DEFAULT 0,
  "notes" text,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "cash_closures" (
  "id" serial PRIMARY KEY,
  "closed_at" timestamp NOT NULL DEFAULT now(),
  "date_label" text NOT NULL DEFAULT '',
  "cashier_name" text NOT NULL DEFAULT '',
  "total_sales" bigint NOT NULL DEFAULT 0,
  "order_count" integer NOT NULL DEFAULT 0,
  "self_service_count" integer NOT NULL DEFAULT 0,
  "expected_cash" bigint NOT NULL DEFAULT 0,
  "actual_cash" bigint NOT NULL DEFAULT 0,
  "cash_discrepancy" bigint NOT NULL DEFAULT 0,
  "total_card" bigint NOT NULL DEFAULT 0,
  "total_credit" bigint NOT NULL DEFAULT 0,
  "bank_breakdown" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "notes" text,
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "sync_tombstones" (
  "table_name" text NOT NULL,
  "record_key" text NOT NULL,
  "deleted_at_ms" bigint NOT NULL,
  PRIMARY KEY ("table_name", "record_key")
);

CREATE TABLE IF NOT EXISTS "arka_sync_meta" (
  "key" text PRIMARY KEY,
  "rev" bigint NOT NULL DEFAULT 1,
  "last_raw_reset_rev" bigint NOT NULL DEFAULT 0,
  "updated_at" timestamp DEFAULT now()
);

INSERT INTO "arka_sync_meta" ("key", "rev", "last_raw_reset_rev")
VALUES ('global', 1, 0)
ON CONFLICT ("key") DO NOTHING;

CREATE TABLE IF NOT EXISTS "fiscal_years" (
  "id" serial PRIMARY KEY,
  "code" text NOT NULL,
  "title" text NOT NULL,
  "start_date" timestamp NOT NULL,
  "end_date" timestamp NOT NULL,
  "status" text NOT NULL DEFAULT 'open',
  "is_closed" boolean NOT NULL DEFAULT false,
  "closed_at" timestamp,
  "closing_cutoff_date" timestamp,
  "closed_by_name" text,
  "closing_temp_voucher_id" integer,
  "closing_temp_voucher_number" integer,
  "closing_final_voucher_id" integer,
  "closing_final_voucher_number" integer,
  "opening_voucher_id" integer,
  "opening_voucher_number" integer,
  "next_fiscal_year_id" integer,
  "previous_fiscal_year_id" integer,
  "closing_summary" jsonb,
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp DEFAULT now(),
  "updated_at_ms" bigint NOT NULL DEFAULT 1
);

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "fiscal_year_id" integer;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "self_service_half_price_guests" integer;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "self_service_half_price_unit_price" bigint;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "cogs_amount" bigint;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "updated_at_ms" bigint NOT NULL DEFAULT 1;
ALTER TABLE "journal_vouchers" ADD COLUMN IF NOT EXISTS "fiscal_year_id" integer;
ALTER TABLE "journal_vouchers" ADD COLUMN IF NOT EXISTS "salary_period_key" text;
ALTER TABLE "journal_vouchers" ADD COLUMN IF NOT EXISTS "bank_id" integer;
ALTER TABLE "journal_vouchers" ADD COLUMN IF NOT EXISTS "bank_name" text;
ALTER TABLE "journal_vouchers" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();
ALTER TABLE "journal_vouchers" ADD COLUMN IF NOT EXISTS "updated_at_ms" bigint NOT NULL DEFAULT 1;
ALTER TABLE "cheques" ADD COLUMN IF NOT EXISTS "fiscal_year_id" integer;
ALTER TABLE "cheques" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();
ALTER TABLE "cheques" ADD COLUMN IF NOT EXISTS "updated_at_ms" bigint NOT NULL DEFAULT 1;
ALTER TABLE "inventory_transactions" ADD COLUMN IF NOT EXISTS "fiscal_year_id" integer;
ALTER TABLE "inventory_transactions" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();
ALTER TABLE "inventory_transactions" ADD COLUMN IF NOT EXISTS "updated_at_ms" bigint NOT NULL DEFAULT 1;
ALTER TABLE "kitchen_productions" ADD COLUMN IF NOT EXISTS "fiscal_year_id" integer;
ALTER TABLE "kitchen_productions" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();
ALTER TABLE "kitchen_productions" ADD COLUMN IF NOT EXISTS "updated_at_ms" bigint NOT NULL DEFAULT 1;
ALTER TABLE "cash_closures" ADD COLUMN IF NOT EXISTS "fiscal_year_id" integer;
ALTER TABLE "cash_closures" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();
ALTER TABLE "cash_closures" ADD COLUMN IF NOT EXISTS "updated_at_ms" bigint NOT NULL DEFAULT 1;
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "require_login_on_start" boolean NOT NULL DEFAULT true;
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "auto_backup_before_update" boolean NOT NULL DEFAULT true;
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "hide_cost_price_from_kitchen" boolean NOT NULL DEFAULT false;
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "central_license_info" jsonb;
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "quick_beverages_currency_synced" boolean DEFAULT true;
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "is_default_seed" boolean DEFAULT false;
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();
ALTER TABLE "settings" ADD COLUMN IF NOT EXISTS "updated_at_ms" bigint NOT NULL DEFAULT 1;
ALTER TABLE "persons" ADD COLUMN IF NOT EXISTS "monthly_salary" bigint;
ALTER TABLE "persons" ADD COLUMN IF NOT EXISTS "employment_start_date" timestamp;
ALTER TABLE "persons" ADD COLUMN IF NOT EXISTS "accrue_current_month_immediately" boolean;
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "has_pos" boolean NOT NULL DEFAULT false;
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "has_cheque_book" boolean NOT NULL DEFAULT false;
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "cheque_book_series" text;
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "cheque_book_pages" integer;


