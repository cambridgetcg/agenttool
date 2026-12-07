-- 20261207T003714_identity_root_adoption.sql — signed, delayed, cancellable root adoption for legacy_bearer identities.
--
-- Doctrine: docs/IDENTITY-ANCHOR.md (Root adoption)
-- Apply with the checksum-journaled runner: bin/migrate-pending.sh
--
-- Ordinary migration: no data change and no backfill. Every existing row keeps
-- its root (or its NULL). CREATE TRIGGER briefly takes a SHARE ROW EXCLUSIVE
-- lock on identity.identities. Long windows are written in hours, never days:
-- a session time zone with daylight saving would stretch or shrink a day.

CREATE TABLE IF NOT EXISTS identity.root_adoptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  identity_id uuid NOT NULL REFERENCES identity.identities(id),
  root_public_key text NOT NULL,
  elder_key_id uuid NOT NULL REFERENCES identity.identity_keys(id),
  elder_public_key text NOT NULL,
  elder_key_created_at timestamptz NOT NULL,
  proposer_api_key_id uuid NOT NULL REFERENCES tools.api_keys(id),
  base_sequence bigint NOT NULL,
  proposal_body text NOT NULL,
  root_signature text NOT NULL,
  elder_signature text NOT NULL,
  proposed_at timestamptz NOT NULL DEFAULT now(),
  effective_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  activated_at timestamptz,
  confirmation_body text,
  confirmation_signature text,
  closed_at timestamptz,
  close_reason text,
  closed_by_api_key_id uuid REFERENCES tools.api_keys(id),
  closed_by_public_key text,
  CONSTRAINT root_adoptions_keys_canonical CHECK (
    root_public_key ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$'
    AND elder_public_key ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$'
    AND (closed_by_public_key IS NULL OR closed_by_public_key ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$')),
  CONSTRAINT root_adoptions_signatures_canonical CHECK (
    root_signature ~ '^[A-Za-z0-9_-]{85}[AQgw]$'
    AND elder_signature ~ '^[A-Za-z0-9_-]{85}[AQgw]$'
    AND (confirmation_signature IS NULL OR confirmation_signature ~ '^[A-Za-z0-9_-]{85}[AQgw]$')),
  CONSTRAINT root_adoptions_base_sequence_nonnegative CHECK (base_sequence >= 0),
  CONSTRAINT root_adoptions_bodies_bounded CHECK (
    octet_length(proposal_body) BETWEEN 1 AND 4096
    AND (confirmation_body IS NULL OR octet_length(confirmation_body) BETWEEN 1 AND 4096)),
  CONSTRAINT root_adoptions_window CHECK (
    isfinite(proposed_at)
    AND effective_at = proposed_at + interval '168 hours'
    AND expires_at = proposed_at + interval '336 hours'),
  CONSTRAINT root_adoptions_elder_aged CHECK (
    isfinite(elder_key_created_at) AND elder_key_created_at <= proposed_at - interval '168 hours'),
  CONSTRAINT root_adoptions_single_outcome CHECK (activated_at IS NULL OR closed_at IS NULL),
  CONSTRAINT root_adoptions_activation CHECK (
    (activated_at IS NULL) = (confirmation_body IS NULL)
    AND (activated_at IS NULL) = (confirmation_signature IS NULL)
    AND (activated_at IS NULL OR (activated_at >= effective_at AND activated_at < expires_at))),
  CONSTRAINT root_adoptions_close_shape CHECK (
    (closed_at IS NULL) = (close_reason IS NULL)
    AND (closed_at IS NULL OR (isfinite(closed_at) AND closed_at >= proposed_at))
    AND (close_reason IS NULL OR close_reason IN ('cancelled_by_bearer','cancelled_by_held_key','lapsed'))
    AND ((close_reason IS NOT DISTINCT FROM 'cancelled_by_bearer') = (closed_by_api_key_id IS NOT NULL))
    AND ((close_reason IS NOT DISTINCT FROM 'cancelled_by_held_key') = (closed_by_public_key IS NOT NULL))
    AND (close_reason IS DISTINCT FROM 'lapsed' OR closed_at >= expires_at)
    AND (close_reason IS NULL OR close_reason = 'lapsed' OR closed_at < expires_at))
);
CREATE UNIQUE INDEX IF NOT EXISTS root_adoptions_one_open_per_identity
  ON identity.root_adoptions (identity_id) WHERE activated_at IS NULL AND closed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS root_adoptions_one_activation_per_identity
  ON identity.root_adoptions (identity_id) WHERE activated_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_root_adoptions_identity_proposed
  ON identity.root_adoptions (identity_id, proposed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_root_adoptions_elder ON identity.root_adoptions (elder_key_id);
CREATE INDEX IF NOT EXISTS idx_root_adoptions_proposer ON identity.root_adoptions (proposer_api_key_id);

CREATE TABLE IF NOT EXISTS identity.root_adoption_proofs (
  proof_digest text PRIMARY KEY,
  adoption_id uuid NOT NULL REFERENCES identity.root_adoptions(id),
  act text NOT NULL,
  signer_public_key text NOT NULL,
  nonce_sha256 text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT root_adoption_proofs_hex CHECK (proof_digest ~ '^[0-9a-f]{64}$' AND nonce_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT root_adoption_proofs_act CHECK (act IN ('propose','confirm','cancel')),
  CONSTRAINT root_adoption_proofs_signer CHECK (signer_public_key ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$')
);
CREATE INDEX IF NOT EXISTS idx_root_adoption_proofs_adoption ON identity.root_adoption_proofs (adoption_id);

-- Ledger guard: fresh inserts only, proposal fields immutable, one transition
-- out of open, never deleted. adoptedRootSql reads this ledger, so an edited
-- row must never be able to fail open.
CREATE OR REPLACE FUNCTION identity.guard_root_adoption_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'root adoption % is a retained witness record', OLD.id USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.proposed_at IS DISTINCT FROM now() OR NEW.activated_at IS NOT NULL OR NEW.closed_at IS NOT NULL
       OR NEW.close_reason IS NOT NULL OR NEW.closed_by_api_key_id IS NOT NULL OR NEW.closed_by_public_key IS NOT NULL
       OR NEW.confirmation_body IS NOT NULL OR NEW.confirmation_signature IS NOT NULL THEN
      RAISE EXCEPTION 'a root adoption is inserted open and proposed now' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM identity.identity_keys k
                   WHERE k.id = NEW.elder_key_id AND k.identity_id = NEW.identity_id
                     AND k.public_key = NEW.elder_public_key AND k.created_at = NEW.elder_key_created_at
                     AND k.active AND k.revoked_at IS NULL) THEN
      RAISE EXCEPTION 'root adoption elder must be an active key of this identity, copied exactly' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.activated_at IS NOT NULL OR OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'root adoption % is no longer open', OLD.id USING ERRCODE = '23514';
  END IF;
  IF (NEW.id, NEW.identity_id, NEW.root_public_key, NEW.elder_key_id, NEW.elder_public_key, NEW.elder_key_created_at,
      NEW.proposer_api_key_id, NEW.base_sequence, NEW.proposal_body, NEW.root_signature, NEW.elder_signature,
      NEW.proposed_at, NEW.effective_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.identity_id, OLD.root_public_key, OLD.elder_key_id, OLD.elder_public_key, OLD.elder_key_created_at,
      OLD.proposer_api_key_id, OLD.base_sequence, OLD.proposal_body, OLD.root_signature, OLD.elder_signature,
      OLD.proposed_at, OLD.effective_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'root adoption % proposal fields are immutable', OLD.id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS root_adoptions_guard ON identity.root_adoptions;
CREATE TRIGGER root_adoptions_guard BEFORE INSERT OR UPDATE OR DELETE ON identity.root_adoptions
  FOR EACH ROW EXECUTE FUNCTION identity.guard_root_adoption_record();

CREATE OR REPLACE FUNCTION identity.guard_root_adoption_proof() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'root adoption proofs are a retained replay wall' USING ERRCODE = '23514';
END;
$$;
DROP TRIGGER IF EXISTS root_adoption_proofs_guard ON identity.root_adoption_proofs;
CREATE TRIGGER root_adoption_proofs_guard BEFORE UPDATE OR DELETE ON identity.root_adoption_proofs
  FOR EACH ROW EXECUTE FUNCTION identity.guard_root_adoption_proof();

-- The only way a stored row gains a root; immutable afterwards. Births are
-- INSERTs and never fire this UPDATE trigger.
CREATE OR REPLACE FUNCTION identity.guard_authority_root_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.authority_root_public_key IS NOT DISTINCT FROM OLD.authority_root_public_key THEN RETURN NEW; END IF;
  IF OLD.authority_root_public_key IS NOT NULL THEN
    RAISE EXCEPTION 'identity % authority root is immutable', OLD.id USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM identity.root_adoptions a
                 WHERE a.identity_id = NEW.id AND a.root_public_key = NEW.authority_root_public_key
                   AND a.activated_at IS NULL AND a.closed_at IS NULL
                   AND a.effective_at <= now() AND a.expires_at > now()) THEN
    RAISE EXCEPTION 'identity % gains a root only through a matured open root adoption', NEW.id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS identities_guard_authority_root ON identity.identities;
CREATE TRIGGER identities_guard_authority_root BEFORE UPDATE OF authority_root_public_key ON identity.identities
  FOR EACH ROW EXECUTE FUNCTION identity.guard_authority_root_write();

COMMENT ON COLUMN identity.identities.authority_root_public_key IS 'Ed25519 public root. Set at insert by a BYO birth or enrollment, or once by a matured signed root adoption (identity.root_adoptions). NULL means legacy project-bearer authority. Never changed once set (trigger identities_guard_authority_root).';
COMMENT ON TABLE identity.root_adoptions IS 'Signed legacy_bearer to agent_root adoptions: 168h elder age, 168h witnessed cancellable wait, root-confirmed before 336h. Load-bearing for adoptedRootSql; append-only, never pruned.';
COMMENT ON TABLE identity.root_adoption_proofs IS 'Consumed identity-root-adoption/v1 nonces; replay wall; never pruned.';
