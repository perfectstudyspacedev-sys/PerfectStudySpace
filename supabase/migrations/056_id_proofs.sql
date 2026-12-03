-- 056_id_proofs.sql
-- Aadhaar (ID proof) photos, front and back, kept in the database (the server stack has no
-- file storage service). Rules agreed with the owner on 3 Dec 2026:
--   * images only (JPEG, PNG, WebP), at most 1 MB each; the api checks the bytes themselves;
--   * required on the public sign-up link and on New Registration (not on hourly walk-ins);
--   * while a sign-up is waiting, only the staff member approving it can see the photos;
--     once the student is registered, only the owner and admin can see them;
--   * only the owner and admin can replace a student's photo; the old one is kept (replaced_at);
--   * a student's photos are never deleted; a denied or expired sign-up's photos go with it;
--   * every view is recorded in id_proof_views, which only the admin can read.
-- Both tables have row security on and no policies: only the api (service role) reaches them.
-- Append-only, safe to run twice.

CREATE TABLE IF NOT EXISTS id_proofs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Exactly one owner: a registered student, or a sign-up that is still waiting.
  student_id UUID REFERENCES students(id) ON DELETE RESTRICT,
  signup_request_id UUID REFERENCES signup_requests(id) ON DELETE CASCADE,
  side TEXT NOT NULL CHECK (side IN ('front', 'back')),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  image BYTEA NOT NULL,
  size_bytes INT NOT NULL CHECK (size_bytes BETWEEN 1 AND 1048576),
  uploaded_by_staff_id UUID REFERENCES staff(id) ON DELETE SET NULL, -- null: the student, on the sign-up link
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Set when the owner/admin replaces it, or a newer sign-up photo arrives for a returning student.
  replaced_at TIMESTAMPTZ,
  replaced_by_staff_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  CONSTRAINT id_proofs_one_owner CHECK ((student_id IS NULL) <> (signup_request_id IS NULL)),
  CONSTRAINT id_proofs_size_matches CHECK (octet_length(image) = size_bytes)
);

-- One current photo per side: per student, and per waiting sign-up.
CREATE UNIQUE INDEX IF NOT EXISTS id_proofs_student_current
  ON id_proofs(student_id, side) WHERE student_id IS NOT NULL AND replaced_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS id_proofs_signup_side
  ON id_proofs(signup_request_id, side) WHERE signup_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_id_proofs_student ON id_proofs(student_id, created_at DESC) WHERE student_id IS NOT NULL;

ALTER TABLE id_proofs ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS id_proof_views (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id UUID REFERENCES students(id) ON DELETE RESTRICT,
  signup_request_id UUID REFERENCES signup_requests(id) ON DELETE CASCADE,
  viewed_by_staff_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  -- Name and role at the time, so the log still reads right if the account changes later.
  viewer_name TEXT NOT NULL,
  viewer_role TEXT NOT NULL,
  context TEXT NOT NULL CHECK (context IN ('approval', 'profile')),
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT id_proof_views_one_owner CHECK ((student_id IS NULL) <> (signup_request_id IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_id_proof_views_student ON id_proof_views(student_id, viewed_at DESC) WHERE student_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_id_proof_views_signup ON id_proof_views(signup_request_id) WHERE signup_request_id IS NOT NULL;

ALTER TABLE id_proof_views ENABLE ROW LEVEL SECURITY;

-- A student's photos and view log are never deleted, whoever asks (the api never does;
-- this stops a stray script or a manual DELETE too). Waiting sign-up rows may go.
CREATE OR REPLACE FUNCTION public.id_proofs_keep_student_rows()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF OLD.student_id IS NOT NULL THEN
    RAISE EXCEPTION 'A student''s ID photos and their view log are never deleted';
  END IF;
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS id_proofs_keep_student_rows ON id_proofs;
CREATE TRIGGER id_proofs_keep_student_rows BEFORE DELETE ON id_proofs
  FOR EACH ROW EXECUTE FUNCTION public.id_proofs_keep_student_rows();
DROP TRIGGER IF EXISTS id_proof_views_keep_student_rows ON id_proof_views;
CREATE TRIGGER id_proof_views_keep_student_rows BEFORE DELETE ON id_proof_views
  FOR EACH ROW EXECUTE FUNCTION public.id_proofs_keep_student_rows();

-- Saves one or both sides in one transaction. For a student the current photo of that side is
-- marked replaced (kept); for a waiting sign-up it is overwritten (the student sent it again).
-- A side passed as NULL is left as it is.
CREATE OR REPLACE FUNCTION public.id_proof_save(
  p_student_id uuid, p_signup_id uuid, p_staff_id uuid,
  p_front_mime text, p_front bytea, p_back_mime text, p_back bytea)
RETURNS void
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  r record;
BEGIN
  IF (p_student_id IS NULL) = (p_signup_id IS NULL) THEN
    RAISE EXCEPTION 'id_proof_save needs a student or a sign-up, not both';
  END IF;
  FOR r IN
    SELECT * FROM (VALUES ('front', p_front_mime, p_front), ('back', p_back_mime, p_back)) AS v(side, mime, img)
    WHERE v.img IS NOT NULL
  LOOP
    IF p_student_id IS NOT NULL THEN
      UPDATE id_proofs SET replaced_at = now(), replaced_by_staff_id = p_staff_id
        WHERE student_id = p_student_id AND side = r.side AND replaced_at IS NULL;
    ELSE
      DELETE FROM id_proofs WHERE signup_request_id = p_signup_id AND side = r.side;
    END IF;
    INSERT INTO id_proofs (student_id, signup_request_id, side, mime_type, image, size_bytes, uploaded_by_staff_id)
      VALUES (p_student_id, p_signup_id, r.side, r.mime, r.img, octet_length(r.img), p_staff_id);
  END LOOP;
END $$;

-- At registration from a sign-up: the sign-up's photos (and the views logged while it was
-- approved) move to the student, before the sign-up row is deleted. A returning student's
-- older photo of the same side is marked replaced, not removed. Returns the photos moved.
CREATE OR REPLACE FUNCTION public.id_proof_attach_signup(p_signup_id uuid, p_student_id uuid, p_staff_id uuid)
RETURNS int
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  moved int;
BEGIN
  UPDATE id_proofs SET replaced_at = now(), replaced_by_staff_id = p_staff_id
    WHERE student_id = p_student_id AND replaced_at IS NULL
      AND side IN (SELECT side FROM id_proofs WHERE signup_request_id = p_signup_id);
  UPDATE id_proofs SET student_id = p_student_id, signup_request_id = NULL
    WHERE signup_request_id = p_signup_id;
  GET DIAGNOSTICS moved = ROW_COUNT;
  UPDATE id_proof_views SET student_id = p_student_id, signup_request_id = NULL
    WHERE signup_request_id = p_signup_id;
  RETURN moved;
END $$;

REVOKE ALL ON FUNCTION public.id_proofs_keep_student_rows() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.id_proof_save(uuid, uuid, uuid, text, bytea, text, bytea) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.id_proof_attach_signup(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.id_proof_save(uuid, uuid, uuid, text, bytea, text, bytea) TO service_role;
GRANT EXECUTE ON FUNCTION public.id_proof_attach_signup(uuid, uuid, uuid) TO service_role;
