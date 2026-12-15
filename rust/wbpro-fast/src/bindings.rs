use napi::bindgen_prelude::{Buffer, Float64Array, Uint8Array};
use napi_derive::napi;

use crate::engine::{self, QuotaAggregateResult, ScoreResult, SseTelemetryResult};

#[napi(object)]
pub struct JsScoreResult {
    pub winner_idx: i32,
    pub next_cursor: u32,
    pub reason_code: u8,
    pub ready_count: u32,
    pub viable_count: u32,
}

impl From<ScoreResult> for JsScoreResult {
    fn from(r: ScoreResult) -> Self {
        Self {
            winner_idx: r.winner_idx,
            next_cursor: r.next_cursor,
            reason_code: r.reason_code,
            ready_count: r.ready_count,
            viable_count: r.viable_count,
        }
    }
}

#[napi(object)]
pub struct JsSseTelemetryResult {
    pub event_count: u32,
    pub data_lines: u32,
    pub saw_done: bool,
    pub has_error: bool,
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
    pub total_tokens: u32,
    pub reasoning_tokens: u32,
    pub cached_tokens: u32,
    pub content_bytes: u32,
    pub reasoning_bytes: u32,
    pub finish_reason: Option<String>,
    pub model_id: Option<String>,
}

impl From<SseTelemetryResult> for JsSseTelemetryResult {
    fn from(r: SseTelemetryResult) -> Self {
        Self {
            event_count: r.event_count,
            data_lines: r.data_lines,
            saw_done: r.saw_done,
            has_error: r.has_error,
            prompt_tokens: r.prompt_tokens,
            completion_tokens: r.completion_tokens,
            total_tokens: r.total_tokens,
            reasoning_tokens: r.reasoning_tokens,
            cached_tokens: r.cached_tokens,
            content_bytes: r.content_bytes,
            reasoning_bytes: r.reasoning_bytes,
            finish_reason: r.finish_reason,
            model_id: r.model_id,
        }
    }
}

#[napi(object)]
pub struct JsQuotaAggregateResult {
    pub total_accounts: u32,
    pub enabled_accounts: u32,
    pub ready_accounts: u32,
    pub funded_accounts: u32,
    pub usable_credits: f64,
    pub locked_credits: f64,
    pub unlimited_accounts: u32,
    pub soonest_expiry_ms: f64,
    pub has_soonest_expiry: bool,
    pub soonest_recovery_ms: f64,
    pub has_soonest_recovery: bool,
}

impl From<QuotaAggregateResult> for JsQuotaAggregateResult {
    fn from(q: QuotaAggregateResult) -> Self {
        Self {
            total_accounts: q.total_accounts,
            enabled_accounts: q.enabled_accounts,
            ready_accounts: q.ready_accounts,
            funded_accounts: q.funded_accounts,
            usable_credits: q.usable_credits,
            locked_credits: q.locked_credits,
            unlimited_accounts: q.unlimited_accounts,
            soonest_expiry_ms: q.soonest_expiry_ms,
            has_soonest_expiry: q.has_soonest_expiry,
            soonest_recovery_ms: q.soonest_recovery_ms,
            has_soonest_recovery: q.has_soonest_recovery,
        }
    }
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn score_candidates_fast(
    strategy: u8,
    now_ms: f64,
    cursor: u32,
    is_free_model: bool,
    pinned_idx: i32,
    session_idx: i32,
    expires_at_ms: Float64Array,
    credits_total: Float64Array,
    credits_flags: Uint8Array,
    soonest_expiry_ms: Float64Array,
    blocked_until_ms: Float64Array,
) -> JsScoreResult {
    engine::score_candidates_fast(
        strategy,
        now_ms,
        cursor,
        is_free_model,
        pinned_idx,
        session_idx,
        &expires_at_ms,
        &credits_total,
        &credits_flags,
        &soonest_expiry_ms,
        &blocked_until_ms,
    )
    .into()
}

#[napi]
pub fn parse_sse_telemetry_buffer(buf: Buffer) -> JsSseTelemetryResult {
    engine::parse_sse_telemetry_bytes(buf.as_ref()).into()
}

#[napi]
pub fn aggregate_pool_quota_fast(
    enabled: Uint8Array,
    health_code: Uint8Array,
    credits_total: Float64Array,
    credits_flags: Uint8Array,
    soonest_expiry_ms: Float64Array,
    soonest_cooldown_ms: Float64Array,
    now_ms: f64,
) -> JsQuotaAggregateResult {
    engine::aggregate_pool_quota_fast(
        &enabled,
        &health_code,
        &credits_total,
        &credits_flags,
        &soonest_expiry_ms,
        &soonest_cooldown_ms,
        now_ms,
    )
    .into()
}
