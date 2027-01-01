use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

fn compile_regex(pattern: &str) -> Option<Regex> {
    Regex::new(pattern).ok()
}

fn replace_regex(re: &Option<Regex>, input: &str, replacement: &str) -> String {
    match re {
        Some(compiled) => compiled.replace_all(input, replacement).into_owned(),
        None => input.to_owned(),
    }
}

static PRIVATE_KEY: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_regex(r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----")
});
static COOKIE_HEADER: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_regex(
        r#"(?i)\b((?:Set-)?Cookie)\s*:\s*(?:"[^"]*"|'[^']*'|[^\s,;]+(?:\s*;\s*[^\s,;]+)*)"#,
    )
});
static AUTH_TOKEN_HEADER: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_regex(r"(?i)\b(Authorization)\s*:\s*(?:Token|ApiKey)\s+[A-Za-z0-9._~+/=-]+")
});
static AUTH: LazyLock<Option<Regex>> =
    LazyLock::new(|| compile_regex(r"(?i)\b(Bearer|Basic|ApiKey)\s+[A-Za-z0-9._~+/=-]+"));
static TOKEN_SCHEME: LazyLock<Option<Regex>> =
    LazyLock::new(|| compile_regex(r"\b(Token)\s+[A-Za-z0-9._~+/=-]{16,}"));
static URL_SENSITIVE_QUERY: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_regex(
        r#"(?i)([?&](?:token|access_token|refresh_token|id_token|code|ticket|password|passwd|secret|client_secret|api_key|sig|signature)=)[^&#\s"'<>]+"#,
    )
});
static KEY_VALUE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_regex(
        r#"(?i)\b((?:[A-Z0-9]+[_-])*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|hmac[_-]?key|x-[a-z0-9-]*signature|token|password|passwd|secret|credential|authorization|cookie|dsn))\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&]+)"#,
    )
});
static FLAG_SECRET: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_regex(
        r#"(?i)(--(?:[a-z0-9]+[-_])*(?:api[-_]?key|token|password|passwd|secret|credential))\s+(?:"[^"]*"|'[^']*'|[^\s,;]+)"#,
    )
});
static TOKEN: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_regex(
        r"\b(?:sk-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{20,}|hv[sbr]\.[A-Za-z0-9_-]{12,}|AGE-SECRET-KEY-1[A-Z0-9]{20,}|glpat-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|dckr_(?:oat|pat)_[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{25,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b|aig[hw]1_[A-Fa-f0-9]{64}|aigw1\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.[A-Fa-f0-9]{64}",
    )
});
static URL_AUTH: LazyLock<Option<Regex>> =
    LazyLock::new(|| compile_regex(r"([a-zA-Z][a-zA-Z0-9+.-]*://)[^/@?#\s]+@"));
static WORKLOAD_BEARER: LazyLock<Option<Regex>> =
    LazyLock::new(|| compile_regex(r"aigw1_[A-Fa-f0-9]{64}"));
static EMAIL_PII: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_regex(r"(?i)\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b")
});

fn normalize_key(key: &str) -> String {
    let trimmed = key.trim_start_matches('-');
    let mut normalized = String::with_capacity(trimmed.len() + 4);
    let chars: Vec<char> = trimmed.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if ch == '-' {
            normalized.push('_');
            continue;
        }
        if ch.is_ascii_uppercase() {
            let prev = idx.checked_sub(1).map(|i| chars[i]);
            let next = chars.get(idx + 1).copied();
            let boundary = prev.is_some_and(|p| {
                p != '-'
                    && (p.is_ascii_lowercase()
                        || p.is_ascii_digit()
                        || (p.is_ascii_uppercase() && next.is_some_and(|n| n.is_ascii_lowercase())))
            });
            if boundary {
                normalized.push('_');
            }
        }
        normalized.push(ch.to_ascii_lowercase());
    }
    normalized
}

fn sensitive_key(key: &str) -> bool {
    let key = normalize_key(key);
    [
        "authorization",
        "cookie",
        "set_cookie",
        "api_key",
        "apikey",
        "token",
        "password",
        "passwd",
        "secret",
        "secret_key",
        "credentials",
        "credential",
        "private_key",
        "hmac_key",
    ]
    .contains(&key.as_str())
        || key.ends_with("_token")
        || key.ends_with("_password")
        || key.ends_with("_secret")
        || key.ends_with("_api_key")
        || key.ends_with("_secret_key")
}

/// Extended key matcher used for structured logs (covers PII/DSN/signatures alongside credentials).
pub(crate) fn is_sensitive_log_key(key: &str) -> bool {
    if sensitive_key(key) {
        return true;
    }
    let normalized = normalize_key(key);
    [
        "dsn",
        "email",
        "user_email",
        "actor_email",
        "passphrase",
        "private_key_pem",
        "x_unleash_guard_signature",
        "x_aiguard_signature",
    ]
    .contains(&normalized.as_str())
        || normalized.ends_with("_email")
        || normalized.ends_with("_dsn")
        || normalized.ends_with("_signature")
}

/// Keys carrying human subject identifiers that must be hashed rather than logged in clear text.
pub(crate) fn is_pii_subject_key(key: &str) -> bool {
    let normalized = normalize_key(key);
    matches!(normalized.as_str(), "actor_sub" | "target_subject")
}

/// Scrub email addresses (PII) from free-form log strings.
pub fn redact_pii_emails(input: &str) -> String {
    replace_regex(&EMAIL_PII, input, "[REDACTED_EMAIL]")
}

pub fn clip(input: &str, max: usize) -> String {
    if input.len() <= max {
        return input.to_string();
    }
    let mut end = max;
    while !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…[truncated]", &input[..end])
}

#[derive(Clone)]
pub struct Redactor {
    secrets: Vec<String>,
}
impl Redactor {
    pub fn new(secrets: Vec<String>) -> Self {
        let mut secrets: Vec<String> = secrets.into_iter().filter(|s| s.len() >= 4).collect();
        secrets.sort_by(|left, right| right.len().cmp(&left.len()).then_with(|| left.cmp(right)));
        secrets.dedup();
        Self { secrets }
    }
    /// Extend a redaction dictionary without exposing or mutating its values.
    /// Captured diagnostics must merge private runtime and caller secrets
    /// before masking the original bytes, including overlapping values.
    pub fn with_secrets(&self, values: impl IntoIterator<Item = String>) -> Self {
        Self::new(self.secrets.iter().cloned().chain(values).collect())
    }
    /// Combine literal dictionaries without changing either source. Longer
    /// values precede their prefixes so masking cannot expose a secret suffix.
    pub fn union(&self, other: &Self) -> Self {
        self.with_secrets(other.secrets.iter().cloned())
    }
    /// Require exact membership for every known literal secret in `other`.
    /// Conservatively require descending lengths to mask longer secrets first;
    /// overlapping values do not imply coverage of another dictionary.
    pub fn covers(&self, other: &Self) -> bool {
        self.secrets
            .windows(2)
            .all(|pair| pair[0].len() >= pair[1].len())
            && other
                .secrets
                .iter()
                .all(|secret| self.secrets.contains(secret))
    }
    pub(crate) fn secret_literals(&self) -> &[String] {
        &self.secrets
    }
    pub fn text(&self, input: &str) -> String {
        let mut s = input.to_string();
        for secret in &self.secrets {
            s = s.replace(secret, "[REDACTED]");
        }
        s = replace_regex(&PRIVATE_KEY, &s, "[REDACTED PRIVATE KEY]");
        s = replace_regex(&COOKIE_HEADER, &s, "$1=[REDACTED]");
        s = replace_regex(&AUTH_TOKEN_HEADER, &s, "$1=[REDACTED]");
        s = replace_regex(&AUTH, &s, "$1 [REDACTED]");
        s = replace_regex(&TOKEN_SCHEME, &s, "$1 [REDACTED]");
        s = replace_regex(&TOKEN, &s, "[REDACTED]");
        s = replace_regex(&URL_AUTH, &s, "$1[REDACTED]@");
        s = replace_regex(&URL_SENSITIVE_QUERY, &s, "$1[REDACTED]");
        s = replace_regex(&KEY_VALUE, &s, "$1=[REDACTED]");
        replace_regex(&FLAG_SECRET, &s, "$1 [REDACTED]")
    }

    /// Application content may not carry a credential provisioned for a
    /// broker or worker, even when only its digest is held by this Store.
    pub(crate) fn preserves_session_message(&self, input: &str) -> bool {
        let has_workload_bearer = WORKLOAD_BEARER
            .as_ref()
            .is_some_and(|re| re.is_match(input));
        !has_workload_bearer && self.text(input) == input
    }
    /// Mask a bounded plain-text capture before lossy UTF-8 decoding.
    ///
    /// A truncated capture may end within a known literal secret. Mark full
    /// occurrences and secret-prefix suffixes on the original bytes, then mask
    /// their union. Neither periodic nor overlapping secrets can move the cut
    /// into another occurrence or conceal an unfinished longer secret.
    /// This protects literal known bytes, not arbitrary secret encodings. JSONL
    /// must instead retain complete records and mask their decoded values.
    pub fn captured_text(&self, input: &[u8], truncated: bool) -> String {
        if !truncated || self.secrets.is_empty() {
            return self.text(&String::from_utf8_lossy(input));
        }
        let patterns: Vec<_> = self
            .secrets
            .iter()
            .map(|secret| (secret.as_bytes(), prefix_table(secret.as_bytes())))
            .collect();
        let mut hidden = vec![false; input.len()];
        for (secret, prefix) in &patterns {
            mark_literal_bytes(input, secret, prefix, &mut hidden);
        }
        let tail = patterns
            .iter()
            .map(|(secret, prefix)| {
                // Only a proper prefix can be an unfinished secret. Restrict
                // the KMP scan to the suffix that could contain such a prefix.
                let start = input.len().saturating_sub(secret.len() - 1);
                let mut matched = 0;
                for &byte in &input[start..] {
                    while matched > 0 && secret[matched] != byte {
                        matched = prefix[matched - 1];
                    }
                    if secret[matched] == byte {
                        matched += 1;
                    }
                }
                matched
            })
            .max()
            .unwrap_or(0);
        if tail > 0 {
            hidden[input.len() - tail..].fill(true);
        }
        let mut bytes = Vec::with_capacity(input.len());
        let mut index = 0;
        while index < input.len() {
            if hidden[index] {
                bytes.extend_from_slice(b"[REDACTED]");
                while index < input.len() && hidden[index] {
                    index += 1;
                }
            } else {
                bytes.push(input[index]);
                index += 1;
            }
        }
        self.text(&String::from_utf8_lossy(&bytes))
    }
    pub fn value(&self, input: &Value) -> Value {
        self.value_with_string_limit(input, Some(32_768))
    }
    /// Mask structured values without truncating strings. Callers must enforce
    /// their own serialized size limit before persistence or transport.
    pub fn value_unclipped(&self, input: &Value) -> Value {
        self.value_with_string_limit(input, None)
    }
    fn value_with_string_limit(&self, input: &Value, max_string_bytes: Option<usize>) -> Value {
        match input {
            Value::String(s) => {
                let masked = self.text(s);
                Value::String(match max_string_bytes {
                    Some(max) => clip(&masked, max),
                    None => masked,
                })
            }
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(k, v)| {
                        // Kubernetes records this public disablement flag in the exact admitted spec.
                        let public_no_automount =
                            k == "automountServiceAccountToken" && v == &Value::Bool(false);
                        (
                            self.text(k),
                            if sensitive_key(k) && !public_no_automount {
                                Value::String("[REDACTED]".into())
                            } else {
                                self.value_with_string_limit(v, max_string_bytes)
                            },
                        )
                    })
                    .collect(),
            ),
            Value::Array(items) => {
                let mut hide_next = false;
                Value::Array(
                    items
                        .iter()
                        .map(|v| {
                            let hide = hide_next;
                            hide_next = v
                                .as_str()
                                .is_some_and(|s| s.starts_with('-') && sensitive_key(s));
                            if hide {
                                Value::String("[REDACTED]".into())
                            } else {
                                self.value_with_string_limit(v, max_string_bytes)
                            }
                        })
                        .collect(),
                )
            }
            _ => input.clone(),
        }
    }
}

fn prefix_table(pattern: &[u8]) -> Vec<usize> {
    let mut prefix = vec![0; pattern.len()];
    let mut matched = 0;
    for index in 1..pattern.len() {
        while matched > 0 && pattern[matched] != pattern[index] {
            matched = prefix[matched - 1];
        }
        if pattern[matched] == pattern[index] {
            matched += 1;
        }
        prefix[index] = matched;
    }
    prefix
}

/// Mark all literal matches in one KMP scan. A frontier avoids marking a byte
/// twice per secret, even when complete matches overlap periodically.
fn mark_literal_bytes(input: &[u8], pattern: &[u8], prefix: &[usize], hidden: &mut [bool]) {
    let mut matched = 0;
    let mut marked_until = 0;
    for (index, &byte) in input.iter().enumerate() {
        while matched > 0 && pattern[matched] != byte {
            matched = prefix[matched - 1];
        }
        if pattern[matched] == byte {
            matched += 1;
        }
        if matched == pattern.len() {
            let start = (index + 1 - pattern.len()).max(marked_until);
            hidden[start..=index].fill(true);
            marked_until = index + 1;
            matched = prefix[matched - 1];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn masks_known_secret_and_bearer_before_storage() {
        let r = Redactor::new(vec!["actual-secret-value".into()]);
        let s = r.text("x=actual-secret-value Authorization: Bearer abcdefghijklmnopqrstuvwxyz");
        assert!(!s.contains("actual-secret-value"));
        assert!(!s.contains("abcdefghijklmnopqrstuvwxyz"));
    }
    #[test]
    fn masks_nested_sensitive_keys_and_argv_flags() {
        let r = Redactor::new(vec![]);
        let v=r.value(&json!({"nested":{"api_key":"never-log-this"},"argv":["tool","--token","very-private-value"]}));
        assert!(!v.to_string().contains("never-log-this"));
        assert!(!v.to_string().contains("very-private-value"));
    }
    #[test]
    fn preserves_only_the_public_kubernetes_no_automount_flag() {
        let r = Redactor::new(vec![]);
        let input = json!({
            "spec": {"automountServiceAccountToken": false},
            "other": [
                {"automountServiceAccountToken": true},
                {"automountServiceAccountToken": "false"},
                {"automountServiceAccountToken": {"value": "fixture-value"}},
                {"automount_service_account_token": false},
                {"accessToken": false}
            ]
        });
        let expected = json!({
            "spec": {"automountServiceAccountToken": false},
            "other": [
                {"automountServiceAccountToken": "[REDACTED]"},
                {"automountServiceAccountToken": "[REDACTED]"},
                {"automountServiceAccountToken": "[REDACTED]"},
                {"automount_service_account_token": "[REDACTED]"},
                {"accessToken": "[REDACTED]"}
            ]
        });
        assert_eq!(r.value(&input), expected);
        assert_eq!(r.value_unclipped(&input), expected);
    }
    #[test]
    fn unclipped_values_preserve_long_strings_and_share_structured_masking() {
        let r = Redactor::new(vec!["fixture-known-secret".into()]);
        let long = "x".repeat(40_000);
        let input = json!({"entries":[{
            "body":long,
            "literal":"fixture-known-secret",
            "api_key":"fixture-key-value",
            "argv":["tool","--token","fixture-argument-value"]
        }]});
        let mut expected = json!({"entries":[{
            "body":long,
            "literal":"[REDACTED]",
            "api_key":"[REDACTED]",
            "argv":["tool","--token","[REDACTED]"]
        }]});
        assert_eq!(r.value_unclipped(&input), expected);
        expected["entries"][0]["body"] =
            Value::String(format!("{}…[truncated]", "x".repeat(32_768)));
        assert_eq!(r.value(&input), expected);
    }
    #[test]
    fn union_covers_exact_filtered_dictionaries_without_mutating_sources() {
        let left = Redactor::new(vec!["fixture-shared-long".into(), "fixture-left".into()]);
        let right = Redactor::new(vec![
            "fixture-shared-long".into(),
            "fixture-right".into(),
            "abc".into(),
        ]);
        let original_left = left.secrets.clone();
        let original_right = right.secrets.clone();
        let combined = left.union(&right);
        assert!(combined.covers(&left) && combined.covers(&right));
        assert!(!left.covers(&right) && !right.covers(&left));
        assert!(
            !Redactor::new(vec!["fixture-shared".into()])
                .covers(&Redactor::new(vec!["fixture-shared-long".into()]))
        );
        assert!(Redactor::new(vec![]).covers(&Redactor::new(vec!["abc".into()])));
        assert_eq!(
            combined.text("fixture-left fixture-right fixture-shared-long"),
            "[REDACTED] [REDACTED] [REDACTED]"
        );
        assert_eq!(left.secrets, original_left);
        assert_eq!(right.secrets, original_right);
    }
    #[test]
    fn union_masks_longer_secrets_before_known_prefixes_and_deduplicates() {
        let prefix = Redactor::new(vec!["fixture-prefix".into()]);
        let longer = Redactor::new(vec!["fixture-prefix-canary-tail".into()]);
        let normalized_order = Redactor::new(vec![
            "fixture-prefix".into(),
            "fixture-prefix-canary-tail".into(),
        ]);
        assert!(normalized_order.covers(&longer));
        assert_eq!(
            normalized_order.text("fixture-prefix-canary-tail fixture-prefix"),
            "[REDACTED] [REDACTED]"
        );
        let combined = prefix.union(&longer);
        assert_eq!(
            combined.text("fixture-prefix-canary-tail fixture-prefix"),
            "[REDACTED] [REDACTED]"
        );
        assert_eq!(combined.union(&longer).secrets, combined.secrets);
        assert!(combined.covers(&prefix) && combined.covers(&longer));
        assert!(combined.covers(&normalized_order));
    }
    #[test]
    fn leaves_readable_safe_text_and_utf8() {
        let r = Redactor::new(vec![]);
        assert_eq!(r.text("Événement : cargo test"), "Événement : cargo test");
    }
    #[test]
    fn new_and_with_secrets_sort_descending_satisfy_covers_and_mask_long_before_short() {
        let longer_only = Redactor::new(vec!["fixture-prefix-canary-tail".into()]);
        let ordered = Redactor::new(vec![
            "fixture-prefix".into(),
            "fixture-prefix-canary-tail".into(),
            "abc".into(),
            "fixture-prefix".into(),
        ]);
        assert!(ordered.covers(&longer_only));
        assert_eq!(
            ordered.text("fixture-prefix-canary-tail fixture-prefix abc"),
            "[REDACTED] [REDACTED] abc"
        );
        let extended = Redactor::new(vec!["fixture-prefix".into()])
            .with_secrets(["fixture-prefix-canary-tail".into(), "fixture-prefix".into()]);
        assert!(extended.covers(&longer_only));
        assert_eq!(
            extended.text("fixture-prefix-canary-tail fixture-prefix"),
            "[REDACTED] [REDACTED]"
        );
        let tied = Redactor::new(vec!["bbbb".into(), "aaaa".into(), "bbbb".into()]);
        assert_eq!(tied.secrets, vec!["aaaa".to_string(), "bbbb".to_string()]);
    }
    #[test]
    fn masks_camelcase_sensitive_keys_while_preserving_snake_and_kebab_keys() {
        let r = Redactor::new(vec![]);
        let input = json!({
            "accessToken": "canary-access-token",
            "apiKey": "canary-api-key",
            "clientSecret": "canary-client-secret",
            "privateKey": "canary-private-key",
            "refreshToken": "canary-refresh-token",
            "idToken": "canary-id-token",
            "sessionToken": "canary-session-token",
            "authToken": "canary-auth-token",
            "customApiKey": "canary-custom-api-key",
            "APIToken": "canary-acronym-api-token",
            "api_key": "canary-snake-api-key",
            "api-key": "canary-kebab-api-key",
            "Set-Cookie": "canary-set-cookie",
            "X-API-Key": "canary-header-api-key",
            "argv": ["tool", "--accessToken", "canary-argv-camel", "--api-key", "canary-argv-kebab"],
            "sessionId": "safe-session-id",
            "publicKey": "safe-public-key",
            "tokenCount": 42,
            "clientId": "safe-client-id"
        });
        let redacted = r.value(&input);
        for secret in [
            "canary-access-token",
            "canary-api-key",
            "canary-client-secret",
            "canary-private-key",
            "canary-refresh-token",
            "canary-id-token",
            "canary-session-token",
            "canary-auth-token",
            "canary-custom-api-key",
            "canary-acronym-api-token",
            "canary-snake-api-key",
            "canary-kebab-api-key",
            "canary-set-cookie",
            "canary-header-api-key",
            "canary-argv-camel",
            "canary-argv-kebab",
        ] {
            assert!(
                !redacted.to_string().contains(secret),
                "sensitive field value leaked: {secret}"
            );
        }
        assert_eq!(redacted["sessionId"], "safe-session-id");
        assert_eq!(redacted["publicKey"], "safe-public-key");
        assert_eq!(redacted["tokenCount"], 42);
        assert_eq!(redacted["clientId"], "safe-client-id");
    }
    #[test]
    fn masks_bare_three_segment_base64url_jwt_tokens() {
        let r = Redactor::new(vec![]);
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJlX3ZhbHVl";
        let jwt_urlsafe =
            "eyJ0eXAiOiJKV1QtXzEifQ.eyJzY29wZV9hIjoiYWJjLV8ifQ.c2lnX2FiYy0xMjM0NTY3ODkw";
        let masked = r.text(&format!("token={jwt} next {jwt_urlsafe}"));
        assert!(!masked.contains("eyJhbGci"));
        assert!(!masked.contains("eyJzdWI"));
        assert!(!masked.contains("c2lnbmF0dXJl"));
        assert!(!masked.contains("eyJ0eXAi"));
        assert!(!masked.contains("c2lnX2FiYy"));
        assert_eq!(masked, "token=[REDACTED] next [REDACTED]");
        let structured = r.value(&json!({"note": format!("raw {jwt}")}));
        assert_eq!(structured["note"], "raw [REDACTED]");
        assert_eq!(r.text("eyJshort.eyJshort"), "eyJshort.eyJshort");
    }
    #[test]
    fn captured_text_truncated_in_middle_of_long_overlapping_secret_masks_cleanly() {
        let r = Redactor::new(vec![
            "fixture-prefix".into(),
            "fixture-prefix-canary-tail".into(),
        ]);
        let truncated_mid_long = r.captured_text(b"output fixture-prefix-can", true);
        assert_eq!(truncated_mid_long, "output [REDACTED]");
        assert!(!truncated_mid_long.contains("-can"));
        assert_eq!(
            r.captured_text(b"output fixture-prefix-canary-tail", false),
            "output [REDACTED]"
        );
        let untruncated_full = r.captured_text(b"fixture-prefix-canary-tail", false);
        assert_eq!(untruncated_full, "[REDACTED]");
    }

    #[test]
    fn all_redaction_regexes_compile_and_mask_extended_patterns() {
        assert!(PRIVATE_KEY.is_some());
        assert!(COOKIE_HEADER.is_some());
        assert!(AUTH_TOKEN_HEADER.is_some());
        assert!(AUTH.is_some());
        assert!(TOKEN_SCHEME.is_some());
        assert!(URL_SENSITIVE_QUERY.is_some());
        assert!(KEY_VALUE.is_some());
        assert!(FLAG_SECRET.is_some());
        assert!(TOKEN.is_some());
        assert!(URL_AUTH.is_some());
        assert!(WORKLOAD_BEARER.is_some());
        assert!(EMAIL_PII.is_some());
        assert!(compile_regex("[invalid").is_none());
        assert_eq!(replace_regex(&None, "unchanged", "x"), "unchanged");

        let r = Redactor::new(vec![]);
        let multi_cookie = r.text("Cookie: a=1; session=topsecret_tail; theme=dark ok=1");
        assert!(!multi_cookie.contains("topsecret_tail"));
        assert!(multi_cookie.contains("ok=1"));

        let set_cookie = r.text("Set-Cookie: sid=hidden_999; Path=/; HttpOnly; Secure");
        assert!(!set_cookie.contains("hidden_999"));

        let openbao = r.text(
            "hvs.CAESIFakeVault123456 hvb.FakeBatch12345678 hvr.FakeRec1234567890 \
             AGE-SECRET-KEY-1QYQTESTFAKEAGEKEY000000000000 glpat-FakeGitLab123456",
        );
        for leaked in [
            "CAESIFakeVault123456",
            "FakeBatch12345678",
            "FakeRec1234567890",
            "AGE-SECRET-KEY",
            "glpat-FakeGitLab123456",
        ] {
            assert!(!openbao.contains(leaked), "leaked {leaked}: {openbao}");
        }

        let sk_boundary = r.text("disk-0123456789abcdef task-0123456789abcdef sk-0123456789abcdef");
        assert_eq!(
            sk_boundary,
            "disk-0123456789abcdef task-0123456789abcdef [REDACTED]"
        );

        let query = r.text("https://ex.invalid/cb?token=tok1&code=cd2&password=pw3&ok=yes");
        assert!(!query.contains("tok1"));
        assert!(!query.contains("cd2"));
        assert!(!query.contains("pw3"));
        assert!(query.contains("ok=yes"));

        let email = redact_pii_emails("contact alice.dupont@corp.example for help");
        assert!(!email.contains("alice.dupont@corp.example"));
        assert!(email.contains("[REDACTED_EMAIL]"));

        assert!(is_sensitive_log_key("email"));
        assert!(is_sensitive_log_key("dsn"));
        assert!(is_sensitive_log_key("x-aiguard-signature"));
        assert!(is_sensitive_log_key("secret_key"));
        assert!(!is_sensitive_log_key("request_id"));
        assert!(is_pii_subject_key("actor_sub"));
        assert!(is_pii_subject_key("target_subject"));
        assert!(!is_pii_subject_key("tenant_id"));
    }

    #[test]
    fn m342_masks_xai_api_keys_in_text_json_and_logs() {
        let r = Redactor::new(vec![]);
        let fake = "xai-test-fake-placeholder-000000000000000000";
        let masked = r.text(&format!("provider key {fake} tail"));
        assert!(
            !masked.contains(fake),
            "xAI placeholder leaked in text: {masked}"
        );
        assert_eq!(masked, "provider key [REDACTED] tail");
        let structured = r.value(&json!({"note": format!("raw {fake}"), "XAI_API_KEY": fake}));
        assert!(!structured.to_string().contains(fake));
        assert_eq!(r.text("xai-short"), "xai-short");
    }
}
