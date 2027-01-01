BEGIN;

-- Initial Payments schema.

CREATE SCHEMA IF NOT EXISTS payments_admin;

CREATE FUNCTION public.preserve_payment_integration() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.integration_id IS DISTINCT FROM OLD.integration_id THEN
    RAISE EXCEPTION 'payment_integration_immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.retire_terminal_refund_submissions() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE refund_transaction_submissions SET completed_at=now()
  WHERE refund_id=NEW.id AND completed_at IS NULL;
  RETURN NEW;
END;
$$;

CREATE TABLE payments_admin.configured_methods (
    integration_id text NOT NULL,
    chain_id bigint NOT NULL,
    token_address text NOT NULL
);

CREATE TABLE payments_admin.configured_profiles (
    chain_id bigint NOT NULL,
    version integer NOT NULL
);

CREATE TABLE payments_admin.staged_rollout (
    singleton boolean NOT NULL,
    fingerprint text NOT NULL,
    CONSTRAINT staged_rollout_singleton_check CHECK (singleton)
);

CREATE VIEW public.active_payment_methods AS
 SELECT DISTINCT integration_id,
    chain_id,
    token_address
   FROM payments_admin.configured_methods;

CREATE VIEW public.active_payment_profiles AS
 SELECT chain_id,
    max(version) AS version
   FROM payments_admin.configured_profiles
  GROUP BY chain_id;

CREATE TABLE public.chain_profile_tokens (
    chain_id bigint NOT NULL,
    version integer NOT NULL,
    token_address text NOT NULL,
    symbol text
);

CREATE TABLE public.chain_profiles (
    chain_id bigint NOT NULL,
    version integer NOT NULL,
    permit2_address text NOT NULL,
    relayer_address text
);

CREATE TABLE public.chain_tokens (
    chain_id bigint NOT NULL,
    address text NOT NULL,
    decimals integer NOT NULL,
    CONSTRAINT chain_tokens_decimals_check CHECK (((decimals >= 0) AND (decimals <= 36)))
);

CREATE TABLE public.chains (
    chain_id bigint NOT NULL,
    CONSTRAINT chains_chain_id_check CHECK ((chain_id > 0))
);

CREATE TABLE public.checkout_chain_checks (
    id uuid NOT NULL,
    session_id uuid NOT NULL,
    payment_id uuid NOT NULL,
    chain_id bigint NOT NULL,
    kind text NOT NULL,
    wallet text NOT NULL,
    approval_tx_hash text,
    status text DEFAULT 'queued'::text NOT NULL,
    generation integer DEFAULT 0 NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_until timestamp with time zone,
    observed_at timestamp with time zone,
    result jsonb,
    request_count integer DEFAULT 1 NOT NULL,
    delivered_at timestamp with time zone,
    CONSTRAINT checkout_chain_checks_kind_check CHECK ((kind = ANY (ARRAY['allowance'::text, 'refund_preparation'::text]))),
    CONSTRAINT checkout_chain_checks_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'complete'::text, 'unavailable'::text])))
);

CREATE TABLE public.checkout_sessions (
    id uuid NOT NULL,
    payment_id uuid NOT NULL,
    refund_id uuid,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    return_url text,
    signature_checks integer DEFAULT 0 NOT NULL,
    refund_wallet_proof_hash text,
    session_token_box text,
    CONSTRAINT checkout_sessions_return_url_check CHECK (((return_url IS NULL) OR ((return_url ~~ 'https://%'::text) AND (length(return_url) <= 2048))))
);

CREATE TABLE public.direct_gas_reservations (
    attempt_id uuid NOT NULL,
    chain_id bigint NOT NULL,
    integration_id text NOT NULL,
    budget_date date NOT NULL,
    max_cost numeric(78,0) NOT NULL,
    relayer_address text,
    relayer_nonce bigint,
    calldata_hash text,
    gas_limit bigint,
    gas_price numeric(78,0),
    CONSTRAINT direct_gas_reservations_max_cost_check CHECK ((max_cost > (0)::numeric))
);

CREATE TABLE public.idempotency_keys (
    principal text NOT NULL,
    scope text NOT NULL,
    key text NOT NULL,
    request_hash text NOT NULL,
    resource_id uuid NOT NULL
);

CREATE TABLE public.integration_order_quota (
    integration_id text NOT NULL,
    window_minute bigint NOT NULL,
    requests integer NOT NULL,
    CONSTRAINT integration_order_quota_requests_check CHECK ((requests > 0))
);

CREATE TABLE public.integration_payment_methods (
    integration_id text NOT NULL,
    chain_id bigint NOT NULL,
    token_address text NOT NULL
);

CREATE TABLE public.integration_refund_quota (
    integration_id text NOT NULL,
    window_minute bigint NOT NULL,
    requests integer NOT NULL,
    CONSTRAINT integration_refund_quota_requests_check CHECK ((requests > 0))
);

CREATE TABLE public.integration_return_origins (
    integration_id text NOT NULL,
    origin text NOT NULL,
    CONSTRAINT integration_return_origins_origin_check CHECK (((origin ~ '^https://[^/?#@]+$'::text) AND (length(origin) <= 255)))
);

CREATE TABLE public.integrations (
    id text NOT NULL
);

CREATE TABLE public.outbox_events (
    id uuid NOT NULL,
    integration_id text NOT NULL,
    event_type text NOT NULL,
    entity_id uuid NOT NULL,
    body jsonb NOT NULL,
    delivered_at timestamp with time zone,
    next_attempt timestamp with time zone DEFAULT now() NOT NULL,
    attempts integer DEFAULT 0 NOT NULL
);

CREATE TABLE public.payment_attempts (
    id uuid NOT NULL,
    payment_id uuid NOT NULL,
    chain_id bigint NOT NULL,
    permit_request_id uuid NOT NULL,
    signature_box text,
    relayer_address text NOT NULL,
    relayer_nonce bigint,
    lease_generation integer DEFAULT 0 NOT NULL,
    lease_until timestamp with time zone,
    next_check timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'reserved'::text NOT NULL,
    calldata_hash text,
    relayer_nonce_block bigint,
    receipt_conflict_at timestamp with time zone,
    nonce_consumed_at timestamp with time zone,
    budget_deferred boolean DEFAULT false NOT NULL,
    CONSTRAINT payment_attempts_status_check CHECK ((status = ANY (ARRAY['reserved'::text, 'signed'::text, 'submission_unknown'::text, 'submitted'::text, 'confirming'::text, 'reconciling'::text, 'confirmed'::text, 'failed'::text])))
);

CREATE TABLE public.payment_method_deploy_pauses (
    integration_id text NOT NULL,
    chain_id bigint NOT NULL,
    token_address text NOT NULL
);

CREATE TABLE public.payment_method_pauses (
    integration_id text NOT NULL,
    chain_id bigint NOT NULL,
    token_address text NOT NULL
);

CREATE TABLE public.payment_method_rollout_pauses (
    integration_id text NOT NULL,
    chain_id bigint NOT NULL,
    token_address text NOT NULL
);

CREATE TABLE public.payments (
    id uuid NOT NULL,
    integration_id text NOT NULL,
    order_id text NOT NULL,
    description text NOT NULL,
    chain_id bigint NOT NULL,
    profile_version integer NOT NULL,
    token_address text NOT NULL,
    amount numeric(78,0) NOT NULL,
    recipient text NOT NULL,
    payer text,
    status text DEFAULT 'open'::text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    confirmed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT payments_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT payments_status_check CHECK ((status = ANY (ARRAY['open'::text, 'processing'::text, 'confirmed'::text, 'expired'::text, 'failed'::text])))
);

CREATE TABLE public.payments_signing_pauses (
    chain_id bigint NOT NULL,
    paused_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT payments_signing_pauses_chain_id_check CHECK ((chain_id > 0))
);

CREATE TABLE public.permit_requests (
    id uuid NOT NULL,
    session_id uuid NOT NULL,
    payment_id uuid NOT NULL,
    chain_id bigint NOT NULL,
    permit2_address text NOT NULL,
    payer text NOT NULL,
    spender text NOT NULL,
    nonce numeric(78,0) NOT NULL,
    deadline bigint NOT NULL
);

CREATE TABLE public.refund_transaction_submissions (
    refund_id uuid NOT NULL,
    chain_id bigint NOT NULL,
    tx_hash text NOT NULL,
    checked_at timestamp with time zone,
    rejected_at timestamp with time zone,
    submitted_at timestamp with time zone DEFAULT now() NOT NULL,
    finalized_revert_at timestamp with time zone,
    scanned_through_block bigint,
    wallet_associated boolean DEFAULT false NOT NULL,
    association_proof_hash text,
    completed_at timestamp with time zone,
    scanned_through_hash text,
    verified_sender text,
    verified_nonce bigint,
    replacement_hash text,
    replacement_block_hash text,
    replacement_scan_block bigint,
    replacement_scan_hash text,
    replacement_payout_seen boolean DEFAULT false NOT NULL,
    orphan_observed boolean DEFAULT false NOT NULL,
    scan_continue_at timestamp with time zone,
    scan_target_block bigint,
    scan_target_hash text,
    claim_generation bigint DEFAULT 0 NOT NULL
);

CREATE TABLE public.refunds (
    id uuid NOT NULL,
    payment_id uuid NOT NULL,
    chain_id bigint NOT NULL,
    amount numeric(78,0) NOT NULL,
    reason text NOT NULL,
    status text DEFAULT 'requested'::text NOT NULL,
    expected_nonce bigint,
    source_address text,
    prepared_block bigint,
    confirmed_at timestamp with time zone,
    prepared_at timestamp with time zone,
    observed_transfer_hash text,
    recovery_checked_at timestamp with time zone,
    observed_transfer_log_index integer,
    first_delivered_at timestamp with time zone,
    nonce_consumed_at timestamp with time zone,
    scan_generation bigint DEFAULT 0 NOT NULL,
    observed_transfer_conflict boolean DEFAULT false NOT NULL,
    observed_transfer_conflict_hash text,
    observed_transfer_conflict_log_index integer,
    observed_transfer_block_hash text,
    observed_transfer_block_number bigint,
    CONSTRAINT refunds_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT refunds_status_check CHECK ((status = ANY (ARRAY['requested'::text, 'awaiting_signature'::text, 'submitted'::text, 'confirming'::text, 'recovery_required'::text, 'confirmed'::text, 'failed'::text, 'canceled'::text])))
);

CREATE TABLE public.settlement_receipt_observations (
    chain_id bigint NOT NULL,
    tx_hash text NOT NULL,
    block_hash text NOT NULL,
    block_number bigint NOT NULL,
    receipt_digest text NOT NULL,
    disputed_at timestamp with time zone
);

CREATE TABLE public.settlement_unconfirmed_payouts (
    chain_id bigint NOT NULL,
    tx_hash text NOT NULL,
    block_hash text NOT NULL,
    block_number bigint NOT NULL,
    transfer_keys text[] DEFAULT '{}'::text[] NOT NULL
);

CREATE VIEW public.refund_reconciliation_blocks AS
 SELECT r.id AS refund_id,
    r.payment_id
   FROM public.refunds r
  WHERE r.observed_transfer_conflict
UNION
 SELECT r.id AS refund_id,
    r.payment_id
   FROM (public.refunds r
     JOIN public.refund_transaction_submissions s ON (((s.refund_id = r.id) AND (s.chain_id = r.chain_id))))
  WHERE ((r.status <> ALL (ARRAY['confirmed'::text, 'failed'::text, 'canceled'::text])) AND (s.rejected_at IS NULL) AND (s.completed_at IS NULL) AND ((EXISTS ( SELECT 1
           FROM public.settlement_unconfirmed_payouts p
          WHERE ((p.chain_id = s.chain_id) AND (p.tx_hash = s.tx_hash)))) OR (EXISTS ( SELECT 1
           FROM public.settlement_receipt_observations o
          WHERE ((o.chain_id = s.chain_id) AND (o.tx_hash = s.tx_hash) AND (o.disputed_at IS NOT NULL))))));

CREATE TABLE public.refund_transfer_conflicts (
    refund_id uuid NOT NULL,
    chain_id bigint NOT NULL,
    tx_hash text NOT NULL,
    log_index integer NOT NULL,
    resolved_at timestamp with time zone,
    block_hash text,
    block_number bigint,
    transfer_amount numeric(78,0)
);

CREATE TABLE public.transaction_candidates (
    chain_id bigint NOT NULL,
    tx_hash text NOT NULL,
    payment_attempt_id uuid,
    refund_id uuid,
    route text NOT NULL,
    raw_box text,
    broadcast_attempted_at timestamp with time zone,
    acknowledged_at timestamp with time zone,
    finalized_receipt_digest text,
    finalized_receipt_block_number bigint,
    finalized_receipt_block_hash text,
    CONSTRAINT transaction_candidates_check CHECK ((num_nonnulls(payment_attempt_id, refund_id) = 1))
);

CREATE TABLE public.transfer_evidence (
    chain_id bigint NOT NULL,
    tx_hash text NOT NULL,
    log_index integer NOT NULL,
    payment_id uuid,
    refund_id uuid,
    block_hash text NOT NULL,
    block_number bigint NOT NULL,
    transfer_amount numeric(78,0),
    CONSTRAINT transfer_evidence_check CHECK ((num_nonnulls(payment_id, refund_id) = 1))
);

ALTER TABLE ONLY payments_admin.configured_methods
    ADD CONSTRAINT configured_methods_pkey PRIMARY KEY (integration_id, chain_id, token_address);

ALTER TABLE ONLY payments_admin.configured_profiles
    ADD CONSTRAINT configured_profiles_pkey PRIMARY KEY (chain_id);

ALTER TABLE ONLY payments_admin.staged_rollout
    ADD CONSTRAINT staged_rollout_pkey PRIMARY KEY (singleton);

ALTER TABLE ONLY public.chain_profile_tokens
    ADD CONSTRAINT chain_profile_tokens_pkey PRIMARY KEY (chain_id, version, token_address);

ALTER TABLE ONLY public.chain_profiles
    ADD CONSTRAINT chain_profiles_pkey PRIMARY KEY (chain_id, version);

ALTER TABLE ONLY public.chain_tokens
    ADD CONSTRAINT chain_tokens_pkey PRIMARY KEY (chain_id, address);

ALTER TABLE ONLY public.chains
    ADD CONSTRAINT chains_pkey PRIMARY KEY (chain_id);

ALTER TABLE ONLY public.checkout_chain_checks
    ADD CONSTRAINT checkout_chain_checks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.checkout_chain_checks
    ADD CONSTRAINT checkout_chain_checks_session_id_kind_wallet_key UNIQUE (session_id, kind, wallet);

ALTER TABLE ONLY public.checkout_sessions
    ADD CONSTRAINT checkout_sessions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.checkout_sessions
    ADD CONSTRAINT checkout_sessions_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY public.direct_gas_reservations
    ADD CONSTRAINT direct_gas_reservations_pkey PRIMARY KEY (attempt_id, budget_date);

ALTER TABLE ONLY public.idempotency_keys
    ADD CONSTRAINT idempotency_keys_pkey PRIMARY KEY (principal, scope, key);

ALTER TABLE ONLY public.integration_order_quota
    ADD CONSTRAINT integration_order_quota_pkey PRIMARY KEY (integration_id);

ALTER TABLE ONLY public.integration_payment_methods
    ADD CONSTRAINT integration_payment_methods_pkey PRIMARY KEY (integration_id, chain_id, token_address);

ALTER TABLE ONLY public.integration_refund_quota
    ADD CONSTRAINT integration_refund_quota_pkey PRIMARY KEY (integration_id);

ALTER TABLE ONLY public.integration_return_origins
    ADD CONSTRAINT integration_return_origins_pkey PRIMARY KEY (integration_id, origin);

ALTER TABLE ONLY public.integrations
    ADD CONSTRAINT integrations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.outbox_events
    ADD CONSTRAINT outbox_events_event_type_entity_id_key UNIQUE (event_type, entity_id);

ALTER TABLE ONLY public.outbox_events
    ADD CONSTRAINT outbox_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_chain_id_relayer_address_relayer_nonce_key UNIQUE (chain_id, relayer_address, relayer_nonce);

ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_id_chain_id_key UNIQUE (id, chain_id);

ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_permit_request_id_key UNIQUE (permit_request_id);

ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.payment_method_deploy_pauses
    ADD CONSTRAINT payment_method_deploy_pauses_pkey PRIMARY KEY (integration_id, chain_id, token_address);

ALTER TABLE ONLY public.payment_method_pauses
    ADD CONSTRAINT payment_method_pauses_pkey PRIMARY KEY (integration_id, chain_id, token_address);

ALTER TABLE ONLY public.payment_method_rollout_pauses
    ADD CONSTRAINT payment_method_rollout_pauses_pkey PRIMARY KEY (integration_id, chain_id, token_address);

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_id_chain_id_key UNIQUE (id, chain_id);

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_integration_id_order_id_key UNIQUE (integration_id, order_id);

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.payments_signing_pauses
    ADD CONSTRAINT payments_signing_pauses_pkey PRIMARY KEY (chain_id);

ALTER TABLE ONLY public.permit_requests
    ADD CONSTRAINT permit_requests_chain_id_permit2_address_payer_nonce_key UNIQUE (chain_id, permit2_address, payer, nonce);

ALTER TABLE ONLY public.permit_requests
    ADD CONSTRAINT permit_requests_payment_chain_key UNIQUE (id, payment_id, chain_id);

ALTER TABLE ONLY public.permit_requests
    ADD CONSTRAINT permit_requests_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.refunds
    ADD CONSTRAINT refund_payment_identity UNIQUE (id, payment_id);

ALTER TABLE ONLY public.refund_transaction_submissions
    ADD CONSTRAINT refund_transaction_submissions_pkey PRIMARY KEY (refund_id, tx_hash);

ALTER TABLE ONLY public.refund_transfer_conflicts
    ADD CONSTRAINT refund_transfer_conflicts_pkey PRIMARY KEY (refund_id, tx_hash, log_index);

ALTER TABLE ONLY public.refunds
    ADD CONSTRAINT refunds_id_chain_id_key UNIQUE (id, chain_id);

ALTER TABLE ONLY public.refunds
    ADD CONSTRAINT refunds_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.settlement_receipt_observations
    ADD CONSTRAINT settlement_receipt_observations_pkey PRIMARY KEY (chain_id, tx_hash, block_hash);

ALTER TABLE ONLY public.settlement_unconfirmed_payouts
    ADD CONSTRAINT settlement_unconfirmed_payouts_pkey PRIMARY KEY (chain_id, tx_hash, block_hash);

ALTER TABLE ONLY public.transaction_candidates
    ADD CONSTRAINT transaction_candidates_pkey PRIMARY KEY (chain_id, tx_hash);

ALTER TABLE ONLY public.transfer_evidence
    ADD CONSTRAINT transfer_evidence_payment_id_key UNIQUE (payment_id);

ALTER TABLE ONLY public.transfer_evidence
    ADD CONSTRAINT transfer_evidence_pkey PRIMARY KEY (chain_id, tx_hash, log_index);

ALTER TABLE ONLY public.transfer_evidence
    ADD CONSTRAINT transfer_evidence_refund_id_key UNIQUE (refund_id);

CREATE UNIQUE INDEX attempt_route_candidate ON public.transaction_candidates USING btree (payment_attempt_id, route) WHERE (payment_attempt_id IS NOT NULL);

CREATE INDEX checkout_chain_checks_queue ON public.checkout_chain_checks USING btree (requested_at) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

CREATE INDEX checkout_session_token_expiry ON public.checkout_sessions USING btree (expires_at) WHERE (session_token_box IS NOT NULL);

CREATE INDEX checkout_sessions_active_expiry ON public.checkout_sessions USING btree (expires_at, payment_id);

CREATE INDEX checkout_sessions_active_payment ON public.checkout_sessions USING btree (payment_id, expires_at);

CREATE INDEX direct_gas_by_day ON public.direct_gas_reservations USING btree (chain_id, budget_date, integration_id);

CREATE INDEX outbox_events_pending_delivery ON public.outbox_events USING btree (next_attempt, id) WHERE (delivered_at IS NULL);

CREATE INDEX outbox_events_pending_integration ON public.outbox_events USING btree (integration_id, next_attempt, id) WHERE (delivered_at IS NULL);

CREATE UNIQUE INDEX payment_active_attempt ON public.payment_attempts USING btree (payment_id) WHERE (status <> ALL (ARRAY['confirmed'::text, 'failed'::text]));

CREATE INDEX payment_attempts_history_due_by_chain ON public.payment_attempts USING btree (chain_id, next_check, id) WHERE ((status <> ALL (ARRAY['confirmed'::text, 'failed'::text])) AND (nonce_consumed_at IS NOT NULL));

CREATE INDEX payment_attempts_live_due_by_chain ON public.payment_attempts USING btree (chain_id, next_check, id) WHERE ((status <> ALL (ARRAY['confirmed'::text, 'failed'::text])) AND (nonce_consumed_at IS NULL));

CREATE INDEX permit_requests_by_session ON public.permit_requests USING btree (session_id);

CREATE INDEX permit_requests_relayer_deadline ON public.permit_requests USING btree (chain_id, spender, deadline);

CREATE UNIQUE INDEX refund_active_source ON public.refunds USING btree (chain_id, source_address) WHERE (status = ANY (ARRAY['awaiting_signature'::text, 'submitted'::text, 'confirming'::text]));

CREATE INDEX refund_submission_queue ON public.refund_transaction_submissions USING btree (checked_at) WHERE ((rejected_at IS NULL) AND (completed_at IS NULL));

CREATE INDEX refund_transfer_conflicts_open ON public.refund_transfer_conflicts USING btree (refund_id) WHERE (resolved_at IS NULL);

CREATE INDEX refunds_by_payment ON public.refunds USING btree (payment_id, id);

CREATE INDEX refunds_due_preparation ON public.refunds USING btree (chain_id, prepared_at, id) WHERE (status = ANY (ARRAY['awaiting_signature'::text, 'submitted'::text, 'confirming'::text, 'recovery_required'::text]));

CREATE INDEX refunds_due_recovery ON public.refunds USING btree (chain_id, recovery_checked_at NULLS FIRST) WHERE ((status = 'recovery_required'::text) AND (first_delivered_at IS NOT NULL) AND (expected_nonce IS NOT NULL) AND (prepared_block IS NOT NULL));

CREATE UNIQUE INDEX refunds_reserved_nonce ON public.refunds USING btree (chain_id, source_address, expected_nonce) WHERE ((status = ANY (ARRAY['awaiting_signature'::text, 'submitted'::text, 'confirming'::text, 'recovery_required'::text])) OR (nonce_consumed_at IS NOT NULL));

CREATE TRIGGER payment_integration_immutable BEFORE UPDATE OF integration_id ON public.payments FOR EACH ROW EXECUTE FUNCTION public.preserve_payment_integration();

CREATE TRIGGER refund_terminal_submissions AFTER UPDATE OF status ON public.refunds FOR EACH ROW WHEN (((old.status IS DISTINCT FROM new.status) AND (new.status = ANY (ARRAY['confirmed'::text, 'failed'::text, 'canceled'::text])))) EXECUTE FUNCTION public.retire_terminal_refund_submissions();

ALTER TABLE ONLY public.chain_profile_tokens
    ADD CONSTRAINT chain_profile_tokens_chain_id_token_address_fkey FOREIGN KEY (chain_id, token_address) REFERENCES public.chain_tokens(chain_id, address);

ALTER TABLE ONLY public.chain_profile_tokens
    ADD CONSTRAINT chain_profile_tokens_chain_id_version_fkey FOREIGN KEY (chain_id, version) REFERENCES public.chain_profiles(chain_id, version);

ALTER TABLE ONLY public.chain_profiles
    ADD CONSTRAINT chain_profiles_chain_id_fkey FOREIGN KEY (chain_id) REFERENCES public.chains(chain_id);

ALTER TABLE ONLY public.chain_tokens
    ADD CONSTRAINT chain_tokens_chain_id_fkey FOREIGN KEY (chain_id) REFERENCES public.chains(chain_id);

ALTER TABLE ONLY public.checkout_chain_checks
    ADD CONSTRAINT checkout_chain_checks_payment_id_chain_id_fkey FOREIGN KEY (payment_id, chain_id) REFERENCES public.payments(id, chain_id);

ALTER TABLE ONLY public.checkout_chain_checks
    ADD CONSTRAINT checkout_chain_checks_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.checkout_sessions(id);

ALTER TABLE ONLY public.checkout_sessions
    ADD CONSTRAINT checkout_refund_payment_identity FOREIGN KEY (refund_id, payment_id) REFERENCES public.refunds(id, payment_id);

ALTER TABLE ONLY public.checkout_sessions
    ADD CONSTRAINT checkout_sessions_payment_id_fkey FOREIGN KEY (payment_id) REFERENCES public.payments(id);

ALTER TABLE ONLY public.checkout_sessions
    ADD CONSTRAINT checkout_sessions_refund_id_fkey FOREIGN KEY (refund_id) REFERENCES public.refunds(id);

ALTER TABLE ONLY public.direct_gas_reservations
    ADD CONSTRAINT direct_gas_reservations_attempt_id_fkey FOREIGN KEY (attempt_id) REFERENCES public.payment_attempts(id);

ALTER TABLE ONLY public.direct_gas_reservations
    ADD CONSTRAINT direct_gas_reservations_chain_id_fkey FOREIGN KEY (chain_id) REFERENCES public.chains(chain_id);

ALTER TABLE ONLY public.direct_gas_reservations
    ADD CONSTRAINT direct_gas_reservations_integration_id_fkey FOREIGN KEY (integration_id) REFERENCES public.integrations(id);

ALTER TABLE ONLY public.integration_order_quota
    ADD CONSTRAINT integration_order_quota_integration_id_fkey FOREIGN KEY (integration_id) REFERENCES public.integrations(id);

ALTER TABLE ONLY public.integration_payment_methods
    ADD CONSTRAINT integration_payment_methods_chain_id_token_address_fkey FOREIGN KEY (chain_id, token_address) REFERENCES public.chain_tokens(chain_id, address);

ALTER TABLE ONLY public.integration_payment_methods
    ADD CONSTRAINT integration_payment_methods_integration_id_fkey FOREIGN KEY (integration_id) REFERENCES public.integrations(id);

ALTER TABLE ONLY public.integration_refund_quota
    ADD CONSTRAINT integration_refund_quota_integration_id_fkey FOREIGN KEY (integration_id) REFERENCES public.integrations(id);

ALTER TABLE ONLY public.integration_return_origins
    ADD CONSTRAINT integration_return_origins_integration_id_fkey FOREIGN KEY (integration_id) REFERENCES public.integrations(id);

ALTER TABLE ONLY public.outbox_events
    ADD CONSTRAINT outbox_events_integration_id_fkey FOREIGN KEY (integration_id) REFERENCES public.integrations(id);

ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_payment_id_chain_id_fkey FOREIGN KEY (payment_id, chain_id) REFERENCES public.payments(id, chain_id);

ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_permit_payment_chain_fkey FOREIGN KEY (permit_request_id, payment_id, chain_id) REFERENCES public.permit_requests(id, payment_id, chain_id);

ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_permit_request_id_fkey FOREIGN KEY (permit_request_id) REFERENCES public.permit_requests(id);

ALTER TABLE ONLY public.payment_method_pauses
    ADD CONSTRAINT payment_method_pauses_integration_id_chain_id_token_addres_fkey FOREIGN KEY (integration_id, chain_id, token_address) REFERENCES public.integration_payment_methods(integration_id, chain_id, token_address);

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_chain_id_profile_version_fkey FOREIGN KEY (chain_id, profile_version) REFERENCES public.chain_profiles(chain_id, version);

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_integration_id_chain_id_token_address_fkey FOREIGN KEY (integration_id, chain_id, token_address) REFERENCES public.integration_payment_methods(integration_id, chain_id, token_address);

ALTER TABLE ONLY public.permit_requests
    ADD CONSTRAINT permit_requests_payment_id_chain_id_fkey FOREIGN KEY (payment_id, chain_id) REFERENCES public.payments(id, chain_id);

ALTER TABLE ONLY public.permit_requests
    ADD CONSTRAINT permit_requests_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.checkout_sessions(id);

ALTER TABLE ONLY public.refund_transaction_submissions
    ADD CONSTRAINT refund_transaction_submissions_refund_id_chain_id_fkey FOREIGN KEY (refund_id, chain_id) REFERENCES public.refunds(id, chain_id);

ALTER TABLE ONLY public.refund_transfer_conflicts
    ADD CONSTRAINT refund_transfer_conflicts_refund_id_fkey FOREIGN KEY (refund_id) REFERENCES public.refunds(id);

ALTER TABLE ONLY public.refunds
    ADD CONSTRAINT refunds_payment_id_chain_id_fkey FOREIGN KEY (payment_id, chain_id) REFERENCES public.payments(id, chain_id);

ALTER TABLE ONLY public.settlement_receipt_observations
    ADD CONSTRAINT settlement_receipt_observations_chain_id_fkey FOREIGN KEY (chain_id) REFERENCES public.chains(chain_id);

ALTER TABLE ONLY public.settlement_unconfirmed_payouts
    ADD CONSTRAINT settlement_unconfirmed_payouts_chain_id_fkey FOREIGN KEY (chain_id) REFERENCES public.chains(chain_id);

ALTER TABLE ONLY public.transaction_candidates
    ADD CONSTRAINT transaction_candidates_payment_attempt_id_chain_id_fkey FOREIGN KEY (payment_attempt_id, chain_id) REFERENCES public.payment_attempts(id, chain_id);

ALTER TABLE ONLY public.transaction_candidates
    ADD CONSTRAINT transaction_candidates_refund_id_chain_id_fkey FOREIGN KEY (refund_id, chain_id) REFERENCES public.refunds(id, chain_id);

ALTER TABLE ONLY public.transfer_evidence
    ADD CONSTRAINT transfer_evidence_chain_id_tx_hash_fkey FOREIGN KEY (chain_id, tx_hash) REFERENCES public.transaction_candidates(chain_id, tx_hash);

ALTER TABLE ONLY public.transfer_evidence
    ADD CONSTRAINT transfer_evidence_payment_id_chain_id_fkey FOREIGN KEY (payment_id, chain_id) REFERENCES public.payments(id, chain_id);

ALTER TABLE ONLY public.transfer_evidence
    ADD CONSTRAINT transfer_evidence_refund_id_chain_id_fkey FOREIGN KEY (refund_id, chain_id) REFERENCES public.refunds(id, chain_id);

COMMIT;
