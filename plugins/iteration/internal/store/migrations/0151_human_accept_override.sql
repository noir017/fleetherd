-- "Accept anyway" is accepted over the reviewer's verdict; landing it again after a restart must know that.
ALTER TABLE human_accepts ADD COLUMN override_verification INTEGER NOT NULL DEFAULT 0;
