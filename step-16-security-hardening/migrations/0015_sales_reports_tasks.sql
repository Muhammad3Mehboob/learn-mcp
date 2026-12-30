-- ============================================================================
-- Migration 0015: MCP Tasks extension support for sales reports
-- ============================================================================
-- reports gains the status values used by the Tasks revision:
--   awaiting_confirmation: the run is waiting for the client to confirm a
--                           range wider than 12 months (form elicitation)
--   cancelled: the task was cancelled (explicit cancel, declined range
--               confirmation, or the creator lost membership)
--
-- Range support: a run may cover a closed month range (from/to, "YYYY-MM")
-- instead of one calendar year. range_start is the first day of from and
-- range_end is the first day after to, so the Workflow's freeze query can
-- use half-open date bounds. Year-only runs leave the range columns null.
--
-- confirmation_key is the inputRequests key of the outstanding
-- elicitation/create request that asks the user to confirm the range.
-- cancel_reason is required for cancelled runs.
--
-- RLS, the connector grants and the existing constraints are unchanged;
-- the status check is replaced with one that includes the new statuses.
-- ============================================================================

alter table public.reports
  drop constraint reports_status_check;

alter table public.reports
  add constraint reports_status_check check (status in (
    'queued', 'running', 'awaiting_confirmation', 'awaiting_approval',
    'published', 'refused', 'failed', 'cancelled'
  ));

alter table public.reports
  add column range_from text
    check (range_from is null or range_from ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  add column range_to text
    check (range_to is null or range_to ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  add column range_start date
    check (range_start is null or range_start::text ~ '^\d{4}-\d{2}-\d{2}$'),
  add column range_end date
    check (range_end is null or range_end::text ~ '^\d{4}-\d{2}-\d{2}$'),
  add column confirmation_key text
    check (confirmation_key is null or length(confirmation_key) <= 100),
  add column cancel_reason text
    check (cancel_reason is null or length(cancel_reason) <= 500);

-- A cancelled run records why; an awaiting_confirmation run carries the
-- range the user was asked to confirm.
alter table public.reports
  add constraint reports_cancelled_reason_check
  check (status <> 'cancelled' or cancel_reason is not null);

alter table public.reports
  add constraint reports_awaiting_confirmation_range_check
  check (status <> 'awaiting_confirmation'
         or (range_from is not null and range_to is not null
             and range_start is not null and range_end is not null));

alter table public.reports
  add constraint reports_awaiting_confirmation_key_required_check
  check (status <> 'awaiting_confirmation' or confirmation_key is not null);
