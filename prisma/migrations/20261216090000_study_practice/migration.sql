CREATE TABLE "study_practice" (
    "user_id" TEXT NOT NULL,
    "client_ts" TEXT NOT NULL,
    "word_id" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT '',
    "result" "StudyResult" NOT NULL,
    "difficulty_delta" DOUBLE PRECISION NOT NULL,
    "study_date" DATE NOT NULL,
    CONSTRAINT "study_practice_pkey" PRIMARY KEY ("user_id", "client_ts")
);
CREATE INDEX "study_practice_word_id_idx" ON "study_practice"("word_id");
ALTER TABLE "study_practice" ADD CONSTRAINT "study_practice_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user_profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "study_practice" ADD CONSTRAINT "study_practice_word_id_fkey" FOREIGN KEY ("word_id") REFERENCES "word"("id") ON DELETE CASCADE ON UPDATE CASCADE;
