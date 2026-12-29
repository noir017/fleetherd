-- What the person wrote when they accepted, kept when the landing fails: "reason" says why it failed then.
ALTER TABLE acceptance_records ADD COLUMN human_reason TEXT NOT NULL DEFAULT '';
