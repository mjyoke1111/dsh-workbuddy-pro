//! High-throughput, zero-allocation Rust core for DSH WorkBuddy Pro:
//! 1. Sub-microsecond, zero-heap-allocation multi-account credit-expiry & cooldown scoring
//! 2. Zero-copy single-pass SSE chunk & token-usage telemetry parser
//! 3. Neumaier-compensated batch pool quota aggregator

pub const EXPIRY_BUCKET_MS: f64 = 24.0 * 3_600_000.0;

pub const STRATEGY_EXPIRE_FIRST: u8 = 0;
pub const STRATEGY_SEQUENTIAL: u8 = 1;
pub const STRATEGY_MOST_CREDITS: u8 = 2;
pub const STRATEGY_ROUND_ROBIN: u8 = 3;

pub const REASON_NONE: u8 = 0;
pub const REASON_MANUAL_PIN: u8 = 1;
pub const REASON_SESSION_AFFINITY: u8 = 2;
pub const REASON_FREE_ZERO_CREDIT: u8 = 3;
pub const REASON_STRATEGY: u8 = 4;
pub const REASON_ALL_COOLED_FALLBACK: u8 = 5;

pub const CREDIT_FLAG_MEASURED: u8 = 1 << 0;
pub const CREDIT_FLAG_UNLIMITED: u8 = 1 << 1;

pub const HEALTH_READY: u8 = 0;
pub const HEALTH_LOW: u8 = 1;
pub const HEALTH_EMPTY: u8 = 2;
pub const HEALTH_COOLING: u8 = 3;
pub const HEALTH_RESTRICTED: u8 = 4;
pub const HEALTH_SESSION_DEAD: u8 = 5;
pub const HEALTH_DISABLED: u8 = 6;

#[derive(Debug, Default, Clone, Copy)]
struct NeumaierSum {
    sum: f64,
    comp: f64,
}

impl NeumaierSum {
    #[inline]
    fn add(&mut self, value: f64) {
        if !value.is_finite() {
            return;
        }
        let t = self.sum + value;
        if self.sum.abs() >= value.abs() {
            self.comp += (self.sum - t) + value;
        } else {
            self.comp += (value - t) + self.sum;
        }
        self.sum = t;
    }

    #[inline]
    fn total(self) -> f64 {
        self.sum + self.comp
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScoreResult {
    pub winner_idx: i32,
    pub next_cursor: u32,
    pub reason_code: u8,
    pub ready_count: u32,
    pub viable_count: u32,
}

#[inline]
fn effective_credit(total: f64, flags: u8) -> Option<f64> {
    if (flags & CREDIT_FLAG_MEASURED) == 0 {
        return None;
    }
    if (flags & CREDIT_FLAG_UNLIMITED) != 0 {
        return Some(f64::INFINITY);
    }
    if total.is_finite() {
        Some(total.max(0.0))
    } else {
        Some(0.0)
    }
}

#[inline]
fn is_known_empty(total: f64, flags: u8) -> bool {
    matches!(effective_credit(total, flags), Some(v) if v <= 0.0)
}

#[inline]
fn is_known_funded(total: f64, flags: u8) -> bool {
    matches!(effective_credit(total, flags), Some(v) if v > 0.0)
}

#[inline]
fn expiry_bucket(soonest_ms: f64) -> f64 {
    if soonest_ms.is_finite() && soonest_ms > 0.0 {
        (soonest_ms / EXPIRY_BUCKET_MS).floor()
    } else {
        f64::INFINITY
    }
}

#[inline]
fn score_tuple(strategy: u8, total: f64, flags: u8, soonest_ms: f64) -> (u8, f64, f64) {
    let funded_rank: u8 = if is_known_funded(total, flags) { 0 } else { 1 };
    let eff = effective_credit(total, flags).unwrap_or(-1.0);
    let bal_rank = -eff;
    let exp_rank = expiry_bucket(soonest_ms);
    if strategy == STRATEGY_MOST_CREDITS {
        (funded_rank, bal_rank, exp_rank)
    } else {
        (funded_rank, exp_rank, bal_rank)
    }
}

#[inline]
fn cmp_tuple(a: (u8, f64, f64), b: (u8, f64, f64)) -> std::cmp::Ordering {
    a.0.cmp(&b.0)
        .then_with(|| a.1.total_cmp(&b.1))
        .then_with(|| a.2.total_cmp(&b.2))
}

/// Zero-heap-allocation multi-account candidate scorer.
/// Assumes candidates are ordered by UID ascending (matching `listCredentials()`).
#[allow(clippy::too_many_arguments)]
pub fn score_candidates_fast(
    strategy: u8,
    now_ms: f64,
    cursor: u32,
    is_free_model: bool,
    pinned_idx: i32,
    session_idx: i32,
    expires_at_ms: &[f64],
    credits_total: &[f64],
    credits_flags: &[u8],
    soonest_expiry_ms: &[f64],
    blocked_until_ms: &[f64],
) -> ScoreResult {
    let n = expires_at_ms
        .len()
        .min(credits_total.len())
        .min(credits_flags.len())
        .min(soonest_expiry_ms.len())
        .min(blocked_until_ms.len());

    if n == 0 {
        return ScoreResult {
            winner_idx: -1,
            next_cursor: cursor,
            reason_code: REASON_NONE,
            ready_count: 0,
            viable_count: 0,
        };
    }

    // Pass 1: determine whether any live (unexpired token) account exists and count ready / tier sizes.
    let mut has_live = false;
    for &exp in &expires_at_ms[..n] {
        if exp > now_ms {
            has_live = true;
            break;
        }
    }

    let mut ready_count: u32 = 0;
    let mut empty_ready_count: u32 = 0;
    let mut viable_ready_count: u32 = 0;
    let mut pinned_ready = false;
    let mut soonest_cooled_idx: usize = usize::MAX;
    let mut soonest_cooled_until = f64::INFINITY;

    for i in 0..n {
        if has_live && expires_at_ms[i] <= now_ms {
            continue;
        }
        let blk = blocked_until_ms[i];
        if blk > now_ms {
            if blk < soonest_cooled_until {
                soonest_cooled_until = blk;
                soonest_cooled_idx = i;
            }
            continue;
        }
        ready_count += 1;
        if pinned_idx >= 0 && i == pinned_idx as usize {
            pinned_ready = true;
        }
        if is_known_empty(credits_total[i], credits_flags[i]) {
            empty_ready_count += 1;
        } else {
            viable_ready_count += 1;
        }
    }

    if ready_count == 0 {
        return ScoreResult {
            winner_idx: if soonest_cooled_idx == usize::MAX { 0 } else { soonest_cooled_idx as i32 },
            next_cursor: 0,
            reason_code: REASON_ALL_COOLED_FALLBACK,
            ready_count: 0,
            viable_count: 0,
        };
    }

    // Explicit manual pin wins whenever ready.
    if pinned_ready {
        return ScoreResult {
            winner_idx: pinned_idx,
            next_cursor: cursor,
            reason_code: REASON_MANUAL_PIN,
            ready_count,
            viable_count: ready_count,
        };
    }

    // Free-model path: prefer healthy zero-credit accounts if any exist.
    if is_free_model {
        let only_empty = empty_ready_count > 0;
        let pool_len = if only_empty { empty_ready_count } else { ready_count };
        if session_idx >= 0 {
            let s = session_idx as usize;
            if s < n
                && (!has_live || expires_at_ms[s] > now_ms)
                && blocked_until_ms[s] <= now_ms
                && (!only_empty || is_known_empty(credits_total[s], credits_flags[s]))
            {
                return ScoreResult {
                    winner_idx: session_idx,
                    next_cursor: cursor,
                    reason_code: REASON_SESSION_AFFINITY,
                    ready_count,
                    viable_count: pool_len,
                };
            }
        }
        let target_pos = cursor % pool_len;
        let mut pos: u32 = 0;
        let mut winner: usize = 0;
        for i in 0..n {
            if has_live && expires_at_ms[i] <= now_ms {
                continue;
            }
            if blocked_until_ms[i] > now_ms {
                continue;
            }
            if only_empty && !is_known_empty(credits_total[i], credits_flags[i]) {
                continue;
            }
            if pos == target_pos {
                winner = i;
                break;
            }
            pos += 1;
        }
        return ScoreResult {
            winner_idx: winner as i32,
            next_cursor: (target_pos + 1) % pool_len,
            reason_code: if only_empty { REASON_FREE_ZERO_CREDIT } else { REASON_STRATEGY },
            ready_count,
            viable_count: pool_len,
        };
    }

    // Paid-model path: filter out known-empty while viable accounts exist.
    let filter_empty = viable_ready_count > 0;
    let pool_len = if filter_empty { viable_ready_count } else { ready_count };

    // Session affinity holds while sticky account remains in viable pool.
    if session_idx >= 0 {
        let s = session_idx as usize;
        if s < n
            && (!has_live || expires_at_ms[s] > now_ms)
            && blocked_until_ms[s] <= now_ms
            && (!filter_empty || !is_known_empty(credits_total[s], credits_flags[s]))
        {
            return ScoreResult {
                winner_idx: session_idx,
                next_cursor: cursor,
                reason_code: REASON_SESSION_AFFINITY,
                ready_count,
                viable_count: pool_len,
            };
        }
    }

    if strategy == STRATEGY_EXPIRE_FIRST || strategy == STRATEGY_MOST_CREDITS {
        let mut best_score = (u8::MAX, f64::INFINITY, f64::INFINITY);
        let mut tie_count: u32 = 0;
        let mut first_best: usize = 0;

        for i in 0..n {
            if has_live && expires_at_ms[i] <= now_ms {
                continue;
            }
            if blocked_until_ms[i] > now_ms {
                continue;
            }
            if filter_empty && is_known_empty(credits_total[i], credits_flags[i]) {
                continue;
            }
            let sc = score_tuple(strategy, credits_total[i], credits_flags[i], soonest_expiry_ms[i]);
            match cmp_tuple(sc, best_score) {
                std::cmp::Ordering::Less => {
                    best_score = sc;
                    tie_count = 1;
                    first_best = i;
                }
                std::cmp::Ordering::Equal => {
                    tie_count += 1;
                }
                std::cmp::Ordering::Greater => {}
            }
        }

        if tie_count <= 1 {
            return ScoreResult {
                winner_idx: first_best as i32,
                next_cursor: cursor,
                reason_code: REASON_STRATEGY,
                ready_count,
                viable_count: pool_len,
            };
        }

        let target_tie = cursor % tie_count;
        if target_tie == 0 {
            return ScoreResult {
                winner_idx: first_best as i32,
                next_cursor: 1 % tie_count,
                reason_code: REASON_STRATEGY,
                ready_count,
                viable_count: pool_len,
            };
        }

        let mut seen: u32 = 0;
        let mut winner = first_best;
        for i in first_best..n {
            if has_live && expires_at_ms[i] <= now_ms {
                continue;
            }
            if blocked_until_ms[i] > now_ms {
                continue;
            }
            if filter_empty && is_known_empty(credits_total[i], credits_flags[i]) {
                continue;
            }
            let sc = score_tuple(strategy, credits_total[i], credits_flags[i], soonest_expiry_ms[i]);
            if cmp_tuple(sc, best_score) == std::cmp::Ordering::Equal {
                if seen == target_tie {
                    winner = i;
                    break;
                }
                seen += 1;
            }
        }
        return ScoreResult {
            winner_idx: winner as i32,
            next_cursor: (target_tie + 1) % tie_count,
            reason_code: REASON_STRATEGY,
            ready_count,
            viable_count: pool_len,
        };
    }

    if strategy == STRATEGY_SEQUENTIAL {
        let mut first_in_pool: usize = usize::MAX;
        for i in 0..n {
            if has_live && expires_at_ms[i] <= now_ms {
                continue;
            }
            if blocked_until_ms[i] > now_ms {
                continue;
            }
            if filter_empty && is_known_empty(credits_total[i], credits_flags[i]) {
                continue;
            }
            if first_in_pool == usize::MAX {
                first_in_pool = i;
            }
            if is_known_funded(credits_total[i], credits_flags[i]) {
                return ScoreResult {
                    winner_idx: i as i32,
                    next_cursor: cursor,
                    reason_code: REASON_STRATEGY,
                    ready_count,
                    viable_count: pool_len,
                };
            }
        }
        return ScoreResult {
            winner_idx: first_in_pool as i32,
            next_cursor: cursor,
            reason_code: REASON_STRATEGY,
            ready_count,
            viable_count: pool_len,
        };
    }

    // Round-robin
    let target_pos = cursor % pool_len;
    let mut pos: u32 = 0;
    let mut winner: usize = 0;
    for i in 0..n {
        if has_live && expires_at_ms[i] <= now_ms {
            continue;
        }
        if blocked_until_ms[i] > now_ms {
            continue;
        }
        if filter_empty && is_known_empty(credits_total[i], credits_flags[i]) {
            continue;
        }
        if pos == target_pos {
            winner = i;
            break;
        }
        pos += 1;
    }
    ScoreResult {
        winner_idx: winner as i32,
        next_cursor: (target_pos + 1) % pool_len,
        reason_code: REASON_STRATEGY,
        ready_count,
        viable_count: pool_len,
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SseTelemetryResult {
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

/// Parse a JSON string starting at `b[pos] == b'"'`, returning `(raw_slice, unescaped_len, next_pos)`.
#[inline]
fn scan_json_str(b: &[u8], mut pos: usize) -> Option<(&[u8], u32, usize)> {
    if pos >= b.len() || b[pos] != b'"' {
        return None;
    }
    pos += 1;
    let start = pos;
    let mut len: u32 = 0;
    while pos < b.len() {
        let c = b[pos];
        if c == b'"' {
            return Some((&b[start..pos], len, pos + 1));
        }
        if c == b'\\' && pos + 1 < b.len() {
            len = len.saturating_add(1);
            pos += 2;
            continue;
        }
        len = len.saturating_add(1);
        pos += 1;
    }
    None
}

#[inline]
fn parse_u32_at(b: &[u8], mut pos: usize) -> Option<(u32, usize)> {
    let start = pos;
    let mut val: u64 = 0;
    while pos < b.len() && b[pos].is_ascii_digit() {
        val = val.saturating_mul(10).saturating_add((b[pos] - b'0') as u64);
        pos += 1;
    }
    if pos == start {
        None
    } else {
        Some((val.min(u32::MAX as u64) as u32, pos))
    }
}

/// Single-pass zero-copy JSON key scanner over one SSE `data:` JSON line.
#[inline]
fn scan_sse_json_line(payload: &[u8], out: &mut SseTelemetryResult) {
    let len = payload.len();
    let mut i = 0;
    while i < len {
        if payload[i] != b'"' {
            i += 1;
            continue;
        }
        let Some((key, _, after_key)) = scan_json_str(payload, i) else {
            break;
        };
        i = after_key;
        while i < len && matches!(payload[i], b' ' | b'\t') {
            i += 1;
        }
        if i >= len || payload[i] != b':' {
            continue;
        }
        i += 1;
        while i < len && matches!(payload[i], b' ' | b'\t') {
            i += 1;
        }
        if i >= len {
            break;
        }

        match key {
            b"content" if payload[i] == b'"' => {
                if let Some((_, slen, next)) = scan_json_str(payload, i) {
                    out.content_bytes = out.content_bytes.saturating_add(slen);
                    i = next;
                }
            }
            b"reasoning_content" if payload[i] == b'"' => {
                if let Some((_, slen, next)) = scan_json_str(payload, i) {
                    out.reasoning_bytes = out.reasoning_bytes.saturating_add(slen);
                    i = next;
                }
            }
            b"model" if out.model_id.is_none() && payload[i] == b'"' => {
                if let Some((raw, _, next)) = scan_json_str(payload, i) {
                    if !raw.is_empty() {
                        if let Ok(s) = std::str::from_utf8(raw) {
                            out.model_id = Some(s.to_string());
                        }
                    }
                    i = next;
                }
            }
            b"finish_reason" if payload[i] == b'"' => {
                if let Some((raw, _, next)) = scan_json_str(payload, i) {
                    if !raw.is_empty() {
                        if let Ok(s) = std::str::from_utf8(raw) {
                            out.finish_reason = Some(s.to_string());
                        }
                    }
                    i = next;
                }
            }
            b"error" => {
                if !(i + 4 <= len && &payload[i..i + 4] == b"null") {
                    out.has_error = true;
                }
            }
            b"prompt_tokens" => {
                if let Some((v, next)) = parse_u32_at(payload, i) {
                    out.prompt_tokens = v;
                    i = next;
                }
            }
            b"completion_tokens" => {
                if let Some((v, next)) = parse_u32_at(payload, i) {
                    out.completion_tokens = v;
                    i = next;
                }
            }
            b"total_tokens" => {
                if let Some((v, next)) = parse_u32_at(payload, i) {
                    out.total_tokens = v;
                    i = next;
                }
            }
            b"reasoning_tokens" => {
                if let Some((v, next)) = parse_u32_at(payload, i) {
                    out.reasoning_tokens = v;
                    i = next;
                }
            }
            b"cached_tokens" => {
                if let Some((v, next)) = parse_u32_at(payload, i) {
                    out.cached_tokens = v;
                    i = next;
                }
            }
            _ => {
                if payload[i] == b'"' {
                    if let Some((_, _, next)) = scan_json_str(payload, i) {
                        i = next;
                    }
                }
            }
        }
    }
}

/// Zero-copy single-pass SSE chunk & token-usage telemetry parser.
pub fn parse_sse_telemetry_bytes(buf: &[u8]) -> SseTelemetryResult {
    let mut out = SseTelemetryResult::default();
    let mut in_event = false;

    for raw_line in buf.split(|&b| b == b'\n') {
        let line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
        if line.is_empty() {
            if in_event {
                out.event_count = out.event_count.saturating_add(1);
                in_event = false;
            }
            continue;
        }
        if line[0] == b':' {
            continue;
        }
        if let Some(rest) = line.strip_prefix(b"data:") {
            in_event = true;
            out.data_lines = out.data_lines.saturating_add(1);
            let mut payload = rest;
            while let Some(&first) = payload.first() {
                if first == b' ' || first == b'\t' {
                    payload = &payload[1..];
                } else {
                    break;
                }
            }
            while let Some(&last) = payload.last() {
                if last == b' ' || last == b'\t' {
                    payload = &payload[..payload.len() - 1];
                } else {
                    break;
                }
            }
            if payload == b"[DONE]" {
                out.saw_done = true;
                continue;
            }
            if payload.first() == Some(&b'{') {
                scan_sse_json_line(payload, &mut out);
            }
        } else if line.starts_with(b"event:") {
            in_event = true;
        }
    }

    if in_event {
        out.event_count = out.event_count.saturating_add(1);
    }
    if out.total_tokens == 0 && (out.prompt_tokens > 0 || out.completion_tokens > 0) {
        out.total_tokens = out.prompt_tokens.saturating_add(out.completion_tokens);
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuotaAggregateResult {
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

/// Neumaier-compensated batch quota aggregator over typed account arrays.
pub fn aggregate_pool_quota_fast(
    enabled: &[u8],
    health_code: &[u8],
    credits_total: &[f64],
    credits_flags: &[u8],
    soonest_expiry_ms: &[f64],
    soonest_cooldown_ms: &[f64],
    now_ms: f64,
) -> QuotaAggregateResult {
    let n = enabled
        .len()
        .min(health_code.len())
        .min(credits_total.len())
        .min(credits_flags.len())
        .min(soonest_expiry_ms.len())
        .min(soonest_cooldown_ms.len());

    let mut enabled_accounts: u32 = 0;
    let mut ready_accounts: u32 = 0;
    let mut funded_accounts: u32 = 0;
    let mut unlimited_accounts: u32 = 0;
    let mut usable_sum = NeumaierSum::default();
    let mut locked_sum = NeumaierSum::default();
    let mut soonest_exp = f64::INFINITY;
    let mut soonest_rec = f64::INFINITY;

    for i in 0..n {
        let is_en = enabled[i] != 0;
        let hc = health_code[i];
        if is_en {
            enabled_accounts += 1;
        }
        let is_usable = is_en && hc != HEALTH_RESTRICTED && hc != HEALTH_SESSION_DEAD;
        if hc == HEALTH_READY || hc == HEALTH_LOW {
            ready_accounts += 1;
        }
        let flags = credits_flags[i];
        if (flags & CREDIT_FLAG_MEASURED) != 0 {
            if (flags & CREDIT_FLAG_UNLIMITED) != 0 {
                if is_usable {
                    unlimited_accounts += 1;
                    funded_accounts += 1;
                }
            } else {
                let total = credits_total[i];
                if total.is_finite() && total > 0.0 {
                    if is_usable {
                        usable_sum.add(total);
                        funded_accounts += 1;
                        let exp = soonest_expiry_ms[i];
                        if exp.is_finite() && exp > 0.0 && exp < soonest_exp {
                            soonest_exp = exp;
                        }
                    } else {
                        locked_sum.add(total);
                    }
                }
            }
        }
        if is_en {
            let cd = soonest_cooldown_ms[i];
            if cd.is_finite() && cd > now_ms && cd < soonest_rec {
                soonest_rec = cd;
            }
        }
    }

    QuotaAggregateResult {
        total_accounts: n as u32,
        enabled_accounts,
        ready_accounts,
        funded_accounts,
        usable_credits: (usable_sum.total() * 100.0).round() / 100.0,
        locked_credits: (locked_sum.total() * 100.0).round() / 100.0,
        unlimited_accounts,
        soonest_expiry_ms: if soonest_exp.is_finite() { soonest_exp } else { 0.0 },
        has_soonest_expiry: soonest_exp.is_finite(),
        soonest_recovery_ms: if soonest_rec.is_finite() { soonest_rec } else { 0.0 },
        has_soonest_recovery: soonest_rec.is_finite(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expire_first_picks_soonest_pack_and_rotates_same_day_ties() {
        let now = 1_700_000_000_000.0;
        let day = EXPIRY_BUCKET_MS;
        let exp = [now + 10.0 * day, now + 10.0 * day, now + 10.0 * day];
        let tot = [100.0, 100.0, 500.0];
        let flg = [CREDIT_FLAG_MEASURED; 3];
        let soonest = [now + 2.0 * day, now + 2.0 * day + 60_000.0, now + 30.0 * day];
        let blk = [0.0; 3];

        let r0 = score_candidates_fast(STRATEGY_EXPIRE_FIRST, now, 0, false, -1, -1, &exp, &tot, &flg, &soonest, &blk);
        assert_eq!(r0.winner_idx, 0);
        assert_eq!(r0.next_cursor, 1);
        assert_eq!(r0.reason_code, REASON_STRATEGY);

        let r1 = score_candidates_fast(STRATEGY_EXPIRE_FIRST, now, r0.next_cursor, false, -1, -1, &exp, &tot, &flg, &soonest, &blk);
        assert_eq!(r1.winner_idx, 1);
        assert_eq!(r1.next_cursor, 0);
    }

    #[test]
    fn free_model_steers_to_zero_credit_accounts_first() {
        let now = 1_700_000_000_000.0;
        let exp = [now + 999_999.0; 3];
        let tot = [500.0, 0.0, 200.0];
        let flg = [CREDIT_FLAG_MEASURED; 3];
        let soonest = [0.0; 3];
        let blk = [0.0; 3];

        let r = score_candidates_fast(STRATEGY_EXPIRE_FIRST, now, 0, true, -1, -1, &exp, &tot, &flg, &soonest, &blk);
        assert_eq!(r.winner_idx, 1);
        assert_eq!(r.reason_code, REASON_FREE_ZERO_CREDIT);
    }

    #[test]
    fn all_cooled_picks_soonest_recovery() {
        let now = 1_700_000_000_000.0;
        let exp = [now + 999_999.0; 3];
        let tot = [100.0; 3];
        let flg = [CREDIT_FLAG_MEASURED; 3];
        let soonest = [0.0; 3];
        let blk = [now + 60_000.0, now + 15_000.0, now + 120_000.0];

        let r = score_candidates_fast(STRATEGY_MOST_CREDITS, now, 2, false, -1, -1, &exp, &tot, &flg, &soonest, &blk);
        assert_eq!(r.winner_idx, 1);
        assert_eq!(r.reason_code, REASON_ALL_COOLED_FALLBACK);
        assert_eq!(r.ready_count, 0);
    }

    #[test]
    fn parses_sse_chunks_usage_and_done() {
        let stream = concat!(
            "data: {\"id\":\"1\",\"model\":\"deepseek-v4\",\"choices\":[{\"delta\":{\"reasoning_content\":\"think\"}}]}\n\n",
            "data: {\"id\":\"1\",\"model\":\"deepseek-v4\",\"choices\":[{\"delta\":{\"content\":\"hello world\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"id\":\"1\",\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":45,\"total_tokens\":165,\"completion_tokens_details\":{\"reasoning_tokens\":20},\"prompt_tokens_details\":{\"cached_tokens\":64}}}\n\n",
            "data: [DONE]\n\n"
        );
        let res = parse_sse_telemetry_bytes(stream.as_bytes());
        assert_eq!(res.event_count, 4);
        assert_eq!(res.data_lines, 4);
        assert!(res.saw_done);
        assert!(!res.has_error);
        assert_eq!(res.model_id.as_deref(), Some("deepseek-v4"));
        assert_eq!(res.finish_reason.as_deref(), Some("stop"));
        assert_eq!(res.prompt_tokens, 120);
        assert_eq!(res.completion_tokens, 45);
        assert_eq!(res.total_tokens, 165);
        assert_eq!(res.reasoning_tokens, 20);
        assert_eq!(res.cached_tokens, 64);
        assert_eq!(res.content_bytes, 11);
        assert_eq!(res.reasoning_bytes, 5);
    }

    #[test]
    fn aggregates_pool_quota_with_locked_and_unlimited() {
        let now = 1_700_000_000_000.0;
        let enabled = [1, 1, 1, 0];
        let health = [HEALTH_READY, HEALTH_RESTRICTED, HEALTH_READY, HEALTH_DISABLED];
        let totals = [120.55, 80.25, 0.0, 50.0];
        let flags = [
            CREDIT_FLAG_MEASURED,
            CREDIT_FLAG_MEASURED,
            CREDIT_FLAG_MEASURED | CREDIT_FLAG_UNLIMITED,
            CREDIT_FLAG_MEASURED,
        ];
        let soonest_exp = [now + 86_400_000.0, now + 1000.0, 0.0, now + 500.0];
        let soonest_cd = [0.0, now + 30_000.0, now + 10_000.0, now + 1_000.0];

        let q = aggregate_pool_quota_fast(&enabled, &health, &totals, &flags, &soonest_exp, &soonest_cd, now);
        assert_eq!(q.total_accounts, 4);
        assert_eq!(q.enabled_accounts, 3);
        assert_eq!(q.ready_accounts, 2);
        assert_eq!(q.funded_accounts, 2);
        assert_eq!(q.unlimited_accounts, 1);
        assert!((q.usable_credits - 120.55).abs() < 1e-9);
        assert!((q.locked_credits - 130.25).abs() < 1e-9);
        assert!(q.has_soonest_expiry);
        assert!((q.soonest_expiry_ms - (now + 86_400_000.0)).abs() < 1e-9);
        assert!(q.has_soonest_recovery);
        assert!((q.soonest_recovery_ms - (now + 10_000.0)).abs() < 1e-9);
    }

    #[test]
    fn manual_pin_and_session_affinity_respect_viability() {
        let now = 1_700_000_000_000.0;
        let exp = [now + 999_999.0; 3];
        let tot = [0.0, 200.0, 100.0];
        let flg = [CREDIT_FLAG_MEASURED; 3];
        let soonest = [0.0; 3];
        let blk = [0.0; 3];

        let pinned = score_candidates_fast(STRATEGY_EXPIRE_FIRST, now, 0, false, 0, -1, &exp, &tot, &flg, &soonest, &blk);
        assert_eq!(pinned.winner_idx, 0);
        assert_eq!(pinned.reason_code, REASON_MANUAL_PIN);

        let sticky = score_candidates_fast(STRATEGY_MOST_CREDITS, now, 0, false, -1, 0, &exp, &tot, &flg, &soonest, &blk);
        assert_eq!(sticky.winner_idx, 1);
        assert_eq!(sticky.reason_code, REASON_STRATEGY);
    }

    #[test]
    fn sse_parser_detects_error_frames_and_derives_total_tokens() {
        let stream = concat!(
            "data: {\"id\":\"e1\",\"error\":{\"code\":14018,\"message\":\"out of credit\"}}\n\n",
            "data: {\"id\":\"e2\",\"usage\":{\"prompt_tokens\":30,\"completion_tokens\":12}}\n\n"
        );
        let res = parse_sse_telemetry_bytes(stream.as_bytes());
        assert!(res.has_error);
        assert!(!res.saw_done);
        assert_eq!(res.total_tokens, 42);
    }

    #[test]
    fn sequential_prefers_first_funded_over_unmeasured() {
        let now = 1_700_000_000_000.0;
        let exp = [now + 999_999.0; 3];
        let tot = [0.0, 50.0, 90.0];
        let flg = [0, CREDIT_FLAG_MEASURED, CREDIT_FLAG_MEASURED];
        let soonest = [0.0; 3];
        let blk = [0.0; 3];

        let r = score_candidates_fast(STRATEGY_SEQUENTIAL, now, 0, false, -1, -1, &exp, &tot, &flg, &soonest, &blk);
        assert_eq!(r.winner_idx, 1);
        assert_eq!(r.reason_code, REASON_STRATEGY);
    }
}
