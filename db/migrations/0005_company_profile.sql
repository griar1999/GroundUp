-- 0005_company_profile.sql
-- Company details collected when a company is created (the set-up screens in
-- public/app.js, POST /api/signup in src/app.js, src/services/companies.js).
--
-- Everything except the name is optional: a new customer must be able to get
-- in with just a company name and fill in the rest later. The lengths here
-- match the checks in src/services/companies.js; the database repeats them so
-- a bug in the API cannot store oversized text.
--
-- These are US-style address fields because the first customers are US
-- contractors. region and postal_code are free text (not a state list or a
-- ZIP pattern) so a company elsewhere is not turned away.
--
-- No new table and no new policy: companies already has row-level security
-- (0001_foundation.sql), so only members of a company can read these columns
-- and only its owner can change them.

ALTER TABLE companies
  ADD COLUMN phone text NOT NULL DEFAULT '' CHECK (length(phone) <= 30),
  ADD COLUMN address_line text NOT NULL DEFAULT '' CHECK (length(address_line) <= 120),
  ADD COLUMN city text NOT NULL DEFAULT '' CHECK (length(city) <= 80),
  ADD COLUMN region text NOT NULL DEFAULT '' CHECK (length(region) <= 40),
  ADD COLUMN postal_code text NOT NULL DEFAULT '' CHECK (length(postal_code) <= 12),
  -- Contractor license number as the company writes it (formats differ by state).
  ADD COLUMN license_number text NOT NULL DEFAULT '' CHECK (length(license_number) <= 40),
  -- What kind of work the company does, in its own words or one of the
  -- suggestions the set-up screen offers. Free text on purpose: nothing about
  -- one customer's trade is hardcoded.
  ADD COLUMN trade text NOT NULL DEFAULT '' CHECK (length(trade) <= 60);
