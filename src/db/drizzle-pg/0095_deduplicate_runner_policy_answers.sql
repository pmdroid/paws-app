CREATE TABLE "runner_policy_answer" (
	"digest" text PRIMARY KEY NOT NULL,
	"answer" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runner_question_answer" ALTER COLUMN "answer" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_question_answer" ADD COLUMN "policy_answer_digest" text;--> statement-breakpoint
ALTER TABLE "runner_question_answer" ADD CONSTRAINT "runner_question_answer_policy_answer_digest_runner_policy_answer_digest_fk" FOREIGN KEY ("policy_answer_digest") REFERENCES "public"."runner_policy_answer"("digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runner_question_answer_policy_digest" ON "runner_question_answer" USING btree ("policy_answer_digest");--> statement-breakpoint
ALTER TABLE "runner_question_answer" ADD CONSTRAINT "runner_question_answer_storage_check" CHECK (("runner_question_answer"."answer" IS NULL) <> ("runner_question_answer"."policy_answer_digest" IS NULL));