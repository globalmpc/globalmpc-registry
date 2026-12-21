-- Existing invitations keep their original affiliation. SQL NULL is not a role.
ALTER TABLE core.invitations
  ALTER COLUMN organization_id DROP NOT NULL,
  ADD CONSTRAINT invitations_organization_required CHECK (
    organization_id IS NOT NULL OR invited_role IS NOT DISTINCT FROM 'administrator'
  );

-- Both existing entry points use this owner-only invoker. Insert the role immediately:
-- a pending invitation without an organization must never exist without an admin role.
CREATE FUNCTION core.insert_invitation(p_id uuid, p_org uuid, p_email text, p_invited_by uuid,
  p_hash text, p_link text, p_role text, p_project uuid, p_basis text)
 RETURNS TABLE(status text, expires_at timestamptz)
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'pg_catalog', 'core', 'pg_temp'
AS $function$
DECLARE
  v_email text := core.normalize_email(p_email);
  v_expires timestamptz := now() + interval '72 hours';
BEGIN
  IF core.current_actor() IS DISTINCT FROM p_invited_by THEN
    RAISE EXCEPTION 'an invitation is created by its inviter' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (p_org IS NULL AND (p_role IS DISTINCT FROM 'administrator' OR p_project IS NOT NULL))
     OR (p_org IS NOT NULL AND NOT EXISTS (SELECT 1 FROM core.organizations WHERE id=p_org)) THEN
    RETURN QUERY SELECT 'organization_unknown'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.subjects WHERE id=p_invited_by AND kind='person') THEN
    RAISE EXCEPTION 'inviter % is not a person in the Registry', p_invited_by USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM core.lock_email(v_email);
  IF core.email_in_use(v_email) THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::timestamptz;
    RETURN;
  END IF;
  INSERT INTO core.invitations
    (id, organization_id, email, invited_by_subject_id, token_hash, created_at, expires_at,
     invited_role, invited_project_id, identity_basis)
  VALUES (p_id, p_org, v_email, p_invited_by, p_hash, now(), v_expires, p_role, p_project, trim(p_basis));
  INSERT INTO core.email_outbox (id, template, recipient, params, state, expires_at, invitation_id)
  VALUES (gen_random_uuid(), 'invitation_link', v_email,
    jsonb_build_object('link', p_link, 'expiresAt', to_char(v_expires AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"')),
    'pending', v_expires, p_id);
  RETURN QUERY SELECT 'created'::text, v_expires;
END $function$;
REVOKE ALL ON FUNCTION core.insert_invitation(uuid,uuid,text,uuid,text,text,text,uuid,text) FROM PUBLIC, mpc_app;

CREATE OR REPLACE FUNCTION core.create_invitation(p_id uuid, p_organization_id uuid, p_email text, p_invited_by uuid, p_token_hash text, p_link text)
 RETURNS TABLE(status text, expires_at timestamptz)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'core', 'pg_temp'
 SET row_security TO 'off'
AS $function$
  SELECT * FROM core.insert_invitation(p_id,p_organization_id,p_email,p_invited_by,p_token_hash,p_link,NULL,NULL,NULL);
$function$;

CREATE OR REPLACE FUNCTION core.create_role_invitation(p_id uuid, p_org uuid, p_email text, p_session uuid, p_hash text, p_link text, p_role text, p_project uuid, p_basis text)
 RETURNS TABLE(status text, expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'core', 'pg_temp'
 SET row_security TO 'off'
AS $function$
DECLARE
  actor core.sessions := core.mfa_lock_session(p_session);
BEGIN
  IF actor.recovery_limited OR NOT EXISTS (
    SELECT 1 FROM core.role_bindings b JOIN core.subjects s ON s.id=b.subject_id
    WHERE b.subject_id=actor.subject_id AND b.role='administrator'
      AND b.revoked_at IS NULL AND b.project_id IS NULL AND b.scope_kind='registry' AND b.jurisdiction IS NULL
      AND s.kind='person' AND s.suspended_at IS NULL AND s.assurance_level='high_assurance'
  ) THEN
    RETURN QUERY SELECT 'not_authorized'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF p_org IS NOT NULL AND p_project IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM core.projects WHERE id=p_project AND (p_role='reviewer' OR owner_organization_id=p_org)
  ) THEN
    RETURN QUERY SELECT 'project_unknown'::text, NULL::timestamptz;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM core.insert_invitation(p_id,p_org,p_email,actor.subject_id,p_hash,p_link,p_role,p_project,p_basis);
END $function$;

CREATE OR REPLACE FUNCTION core.apply_invited_workspace_role()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'core', 'pg_temp'
AS $function$
BEGIN
  UPDATE core.subjects SET assurance_level = CASE WHEN NEW.invited_role='project_member'
    THEN 'identity_bound'::core.assurance_level ELSE 'high_assurance'::core.assurance_level END,
    version=version+1
  WHERE id=NEW.accepted_subject_id AND email=NEW.email AND organization_id IS NOT DISTINCT FROM NEW.organization_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invitation recipient mismatch'; END IF;
  INSERT INTO core.role_bindings(id,subject_id, role, organization_id, project_id, scope_kind, governance_scope)
  VALUES (gen_random_uuid(),NEW.accepted_subject_id, NEW.invited_role,
    CASE WHEN NEW.invited_role <> 'administrator' THEN NEW.organization_id END,
    NEW.invited_project_id, CASE WHEN NEW.invited_role='administrator' THEN 'registry' ELSE 'organization' END, 'none');
  RETURN NEW;
END $function$;
