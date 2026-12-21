CREATE TABLE "work_dependency" (
	"blocker_kind" text NOT NULL,
	"blocker_ref" text NOT NULL,
	"blocked_kind" text NOT NULL,
	"blocked_ref" text NOT NULL,
	CONSTRAINT "work_dependency_pk" PRIMARY KEY("blocked_ref","blocked_kind","blocker_ref","blocker_kind"),
	CONSTRAINT "work_dependency_not_self" CHECK (blocker_kind <> blocked_kind OR blocker_ref <> blocked_ref),
	CONSTRAINT "work_dependency_kind" CHECK (blocker_kind ~ '^[a-z][a-z0-9_-]*$' AND blocked_kind ~ '^[a-z][a-z0-9_-]*$')
);
--> statement-breakpoint
-- Every stored edge came from Linear blocking relations, so both ends are Linear issues.
INSERT INTO "work_dependency" ("blocker_kind", "blocker_ref", "blocked_kind", "blocked_ref")
SELECT 'linear', "blocker_linear_issue_id", 'linear', "blocked_linear_issue_id" FROM "task_block"
ON CONFLICT DO NOTHING;--> statement-breakpoint
DROP TABLE "task_block" CASCADE;--> statement-breakpoint
ALTER TABLE "item_dependency_snapshot" RENAME COLUMN "linear_states" TO "blocker_states";--> statement-breakpoint
ALTER TABLE "item_dependency_snapshot" RENAME COLUMN "linear_identifiers" TO "blocker_keys";--> statement-breakpoint
ALTER TABLE "work_item" ADD COLUMN "parent_item_id" text;--> statement-breakpoint
CREATE INDEX "work_dependency_blocker" ON "work_dependency" USING btree ("blocker_ref","blocker_kind");--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_parent_item_id_work_item_id_fk" FOREIGN KEY ("parent_item_id") REFERENCES "public"."work_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_item_parent" ON "work_item" USING btree ("parent_item_id");