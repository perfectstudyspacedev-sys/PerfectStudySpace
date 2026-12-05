-- 057: limits on the two public forms (the website enquiry form and the /join sign-up link).
--
-- Both forms work without a login, so a bot could flood them: fill a branch's waiting
-- sign-ups up to their ceiling (50) so real students are turned away, or bury the staff in
-- fake enquiries. The api now writes one row here per accepted public submission, with the
-- sender's address, and refuses more than a set number per address per day (the numbers are
-- in supabase/functions/api/index.ts, PUBLIC_FORM_DAILY_LIMIT). Rows older than a day are
-- deleted by the api as it writes, so the table stays tiny.
--
-- Safe to run twice. Only the service role (the api) can reach the table.

CREATE TABLE IF NOT EXISTS public.public_form_submissions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  form text NOT NULL CHECK (form IN ('enquiry', 'signup')),
  ip text NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_public_form_submissions_ip
  ON public.public_form_submissions (form, ip, submitted_at);
CREATE INDEX IF NOT EXISTS idx_public_form_submissions_at
  ON public.public_form_submissions (submitted_at);
ALTER TABLE public.public_form_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.public_form_submissions FROM anon, authenticated;

-- The enquiry form ignores a second enquiry from the same phone for the same branch within a
-- day (a double click, or a bot repeating itself); this index keeps that check quick.
CREATE INDEX IF NOT EXISTS idx_enquiries_branch_phone
  ON public.enquiries (branch_id, phone, created_at);
