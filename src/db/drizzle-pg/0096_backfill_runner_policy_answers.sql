INSERT INTO runner_policy_answer (digest, answer)
SELECT encode(sha256(convert_to(a.answer, 'UTF8')), 'hex'), a.answer
FROM runner_question_answer a
JOIN runner_event e USING (run_id, generation, sequence)
WHERE a.answer IS NOT NULL
  AND (e.type = 'closeout_policy'
       OR (e.type IS NULL AND e.key_id IS NULL AND e.payload->>'type' = 'closeout_policy'))
ON CONFLICT (digest) DO NOTHING;
--> statement-breakpoint
UPDATE runner_question_answer a
SET policy_answer_digest = encode(sha256(convert_to(a.answer, 'UTF8')), 'hex'),
    answer = NULL
FROM runner_event e
WHERE a.answer IS NOT NULL
  AND (e.run_id, e.generation, e.sequence) = (a.run_id, a.generation, a.sequence)
  AND (e.type = 'closeout_policy'
       OR (e.type IS NULL AND e.key_id IS NULL AND e.payload->>'type' = 'closeout_policy'));
