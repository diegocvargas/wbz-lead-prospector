ALTER TYPE "public"."job_kind" ADD VALUE 'instagram_lookup';--> statement-breakpoint
CREATE TABLE "app_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cnpj_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"niche" text NOT NULL,
	"cnaes" jsonb NOT NULL,
	"cities" jsonb NOT NULL,
	"head_office_only" boolean DEFAULT true NOT NULL,
	"with_contact_only" boolean DEFAULT true NOT NULL,
	"min_years" integer DEFAULT 0 NOT NULL,
	"max_leads" integer DEFAULT 500 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"dataset" text,
	"matched" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"created" integer DEFAULT 0 NOT NULL,
	"merged" integer DEFAULT 0 NOT NULL,
	"review" integer DEFAULT 0 NOT NULL,
	"suppressed" integer DEFAULT 0 NOT NULL,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "instagram_profiles" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"handle" text NOT NULL,
	"status" text NOT NULL,
	"bio" text,
	"website" text,
	"followers" integer,
	"media_count" integer,
	"last_post_at" timestamp with time zone,
	"posts_30d" integer DEFAULT 0 NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "places_spend" (
	"campaign_id" uuid NOT NULL,
	"day" date NOT NULL,
	"requests" integer NOT NULL,
	"cost_usd" double precision NOT NULL,
	CONSTRAINT "places_spend_campaign_id_day_pk" PRIMARY KEY("campaign_id","day")
);
--> statement-breakpoint
ALTER TABLE "companies" DROP CONSTRAINT "companies_cnpj_format";--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "legal_name" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "cnae" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "company_size" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "opened_on" date;--> statement-breakpoint
ALTER TABLE "instagram_profiles" ADD CONSTRAINT "instagram_profiles_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "places_spend" ADD CONSTRAINT "places_spend_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "instagram_profiles_fetched_idx" ON "instagram_profiles" USING btree ("fetched_at");--> statement-breakpoint
CREATE INDEX "places_spend_day_idx" ON "places_spend" USING btree ("day");--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_cnpj_format" CHECK ("companies"."cnpj" ~ '^[0-9A-Z]{12}[0-9]{2}$');