ALTER TYPE "public"."job_kind" ADD VALUE 'crm_push';--> statement-breakpoint
ALTER TYPE "public"."job_kind" ADD VALUE 'crm_opt_out';--> statement-breakpoint
CREATE TABLE "crm_links" (
	"external_ref" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"queued_version" timestamp with time zone,
	"pushed_at" timestamp with time zone,
	"last_error" text,
	"conflict_client_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"client_id" integer,
	"deal_id" integer,
	"url" text,
	"crm_stage" text,
	"crm_stage_changed_at" timestamp with time zone,
	"value_cents" bigint,
	"currency" text,
	"opt_out_queued_at" timestamp with time zone,
	"opted_out_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crm_sync" (
	"id" text PRIMARY KEY NOT NULL,
	"suppressions_since" timestamp with time zone,
	"deals_since" timestamp with time zone,
	"started_at" timestamp with time zone,
	"succeeded_at" timestamp with time zone,
	"last_error" text
);
--> statement-breakpoint
ALTER TABLE "crm_links" ADD CONSTRAINT "crm_links_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crm_links_company_idx" ON "crm_links" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "crm_links_status_idx" ON "crm_links" USING btree ("status");