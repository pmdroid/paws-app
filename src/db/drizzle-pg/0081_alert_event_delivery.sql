CREATE TABLE "alert_event_delivery" (
	"event_row_id" bigint NOT NULL,
	"destination" text NOT NULL,
	"delivered_at" bigint NOT NULL,
	CONSTRAINT "alert_event_delivery_event_row_id_destination_pk" PRIMARY KEY("event_row_id","destination")
);
--> statement-breakpoint
ALTER TABLE "alert_event" ADD COLUMN "detail" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_event" ADD COLUMN "observed_at" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "exported_alert" ADD COLUMN "detail" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_event_delivery" ADD CONSTRAINT "alert_event_delivery_event_row_id_alert_event_id_fk" FOREIGN KEY ("event_row_id") REFERENCES "public"."alert_event"("id") ON DELETE cascade ON UPDATE no action;