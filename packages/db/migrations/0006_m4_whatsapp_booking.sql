ALTER TYPE "public"."job_kind" ADD VALUE 'wa_reply';--> statement-breakpoint
ALTER TYPE "public"."job_kind" ADD VALUE 'wa_send';--> statement-breakpoint
ALTER TYPE "public"."job_kind" ADD VALUE 'wa_reminder';--> statement-breakpoint
ALTER TYPE "public"."job_kind" ADD VALUE 'calendar_remove';--> statement-breakpoint
ALTER TYPE "public"."job_kind" ADD VALUE 'notify';--> statement-breakpoint
ALTER TYPE "public"."lead_source" ADD VALUE 'whatsapp';--> statement-breakpoint
ALTER TYPE "public"."suppression_kind" ADD VALUE 'whatsapp';--> statement-breakpoint
CREATE TABLE "calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"conversation_id" uuid,
	"provider" text NOT NULL,
	"external_id" text,
	"status" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"meeting_url" text,
	"manage_url" text,
	"note" text,
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"wa_id" text,
	"wa_user_id" text,
	"phone_e164" text,
	"profile_name" text,
	"mode" text DEFAULT 'bot' NOT NULL,
	"handoff_reason" text,
	"handoff_at" timestamp with time zone,
	"last_inbound_at" timestamp with time zone,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seen_at" timestamp with time zone,
	"agent_lease" timestamp with time zone,
	"send_lease" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_identity" CHECK ("conversations"."wa_id" is not null or "conversations"."wa_user_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "qualifications" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"main_pain" text,
	"service_interest" text,
	"timeline" text,
	"decision_maker" boolean,
	"budget_range" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wa_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"conversation_id" uuid NOT NULL,
	"author" text NOT NULL,
	"status" text NOT NULL,
	"text" text NOT NULL,
	"content" jsonb,
	"readable" boolean DEFAULT true NOT NULL,
	"tapped" text,
	"wa_message_id" text,
	"reply_to" uuid,
	"farewell" boolean DEFAULT false NOT NULL,
	"error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "assistant_messages" ADD COLUMN "proposals" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qualifications" ADD CONSTRAINT "qualifications_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wa_messages" ADD CONSTRAINT "wa_messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wa_messages" ADD CONSTRAINT "wa_messages_reply_to_wa_messages_id_fk" FOREIGN KEY ("reply_to") REFERENCES "public"."wa_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calls_company_idx" ON "calls" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "calls_starts_idx" ON "calls" USING btree ("starts_at");--> statement-breakpoint
CREATE UNIQUE INDEX "calls_slot_key" ON "calls" USING btree ("starts_at") WHERE "calls"."status" in ('pending', 'booked');--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_wa_id_key" ON "conversations" USING btree ("wa_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_wa_user_key" ON "conversations" USING btree ("wa_user_id");--> statement-breakpoint
CREATE INDEX "conversations_company_idx" ON "conversations" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "conversations_last_idx" ON "conversations" USING btree ("last_message_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "wa_messages_wa_id_key" ON "wa_messages" USING btree ("wa_message_id");--> statement-breakpoint
CREATE INDEX "wa_messages_conversation_idx" ON "wa_messages" USING btree ("conversation_id","seq");--> statement-breakpoint
CREATE INDEX "wa_messages_reply_idx" ON "wa_messages" USING btree ("reply_to");--> statement-breakpoint
CREATE INDEX "wa_messages_sent_idx" ON "wa_messages" USING btree ("sent_at");