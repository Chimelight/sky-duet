use crate::config::AppSettings;
use crate::driver::PlatformError;
use crate::transcriber::AiTranscriberStatus;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DEFAULT_GITHUB_OWNER: &str = "Chimelight";
pub const DEFAULT_GITHUB_REPO: &str = "sky-duet";
const MAX_GITHUB_NEW_ISSUE_URL_LEN: usize = 6000;
const MAX_DIAGNOSTIC_LOG_LINES: usize = 150;
const GITHUB_TOKEN_FILENAME: &str = "github_token.secret";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GithubTokenStatus {
    pub configured: bool,
    pub masked_preview: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticIssueInput {
    pub title: String,
    /// `"bug"` or `"enhancement"`
    pub category: String,
    pub module: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticDraft {
    pub title: String,
    pub body_markdown: String,
    pub labels: Vec<String>,
    pub github_new_issue_url: String,
    pub saved_report_path: String,
    pub redacted_log_lines: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmittedIssueResult {
    pub number: u64,
    pub html_url: String,
}

/// Runtime context collected by the desktop host when constructing a diagnostic report.
pub struct DiagnosticContext<'a> {
    pub data_dir: &'a Path,
    pub app_version: &'a str,
    pub settings: &'a AppSettings,
    pub ai_status: &'a AiTranscriberStatus,
    pub recent_logs: &'a [String],
}

/// Redacts local user home paths and bearer/GitHub tokens from arbitrary text.
pub fn redact_sensitive_text(input: &str) -> String {
    let step1 = redact_bearer_tokens(input);
    let step2 = redact_github_tokens(&step1);
    let step3 = redact_windows_user_paths(&step2);
    redact_unix_user_paths(&step3)
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_bearer_token_char(c: char) -> bool {
    !c.is_whitespace()
        && !matches!(
            c,
            '"' | '\'' | ',' | ';' | ')' | ']' | '}' | '>' | '<' | '`'
        )
}

fn redact_bearer_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        let can_start = i == 0 || !is_ident_char(bytes[i - 1]);
        if can_start
            && i + 6 < bytes.len()
            && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer")
            && matches!(bytes[i + 6], b' ' | b'\t')
        {
            let mut j = i + 6;
            while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                j += 1;
            }
            let tok_start = j;
            let rest = &input[tok_start..];
            let mut tok_len = 0;
            for ch in rest.chars() {
                if is_bearer_token_char(ch) {
                    tok_len += ch.len_utf8();
                } else {
                    break;
                }
            }
            if tok_len > 0 {
                out.push_str("[REDACTED_TOKEN]");
                i = tok_start + tok_len;
                continue;
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_github_tokens(input: &str) -> String {
    const PREFIXES: &[&str] = &["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"];
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        let can_start = i == 0 || !is_ident_char(bytes[i - 1]);
        let mut matched_end = None;

        if can_start {
            for prefix in PREFIXES {
                if input[i..].starts_with(prefix) {
                    let after_prefix = i + prefix.len();
                    let mut j = after_prefix;
                    while j < bytes.len() && is_ident_char(bytes[j]) {
                        j += 1;
                    }
                    if j > after_prefix {
                        matched_end = Some(j);
                        break;
                    }
                }
            }
        }

        if let Some(end) = matched_end {
            out.push_str("[REDACTED_TOKEN]");
            i = end;
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }

    out
}

fn is_hard_path_delimiter(c: char) -> bool {
    matches!(
        c,
        '"' | '\''
            | ','
            | ';'
            | ')'
            | '('
            | ']'
            | '['
            | '}'
            | '{'
            | '>'
            | '<'
            | '|'
            | '?'
            | '*'
            | ':'
            | '='
            | '\r'
            | '\n'
            | '\t'
            | '\0'
            | '`'
    )
}

/// Scans a single `<username>` path segment starting at `s`.
/// Supports usernames containing spaces (e.g. `John Doe`) when followed by a valid path separator
/// and another path segment, without swallowing surrounding prose.
fn scan_username_len(s: &str, allow_windows_seps: bool) -> usize {
    let mut end_at_first_ws = None;
    let mut space_count = 0usize;
    let mut idx = 0usize;

    for ch in s.chars() {
        if ch == '/' || ch == '\\' {
            let is_valid_sep = allow_windows_seps || ch == '/';
            if is_valid_sep {
                // Only include spaces if something valid immediately follows the separator.
                let next_idx = idx + ch.len_utf8();
                let after = &s[next_idx..];
                let after_sep_body = if ch == '\\' && after.starts_with('\\') {
                    &after[1..]
                } else {
                    after
                };
                if space_count > 0 {
                    let looks_like_subpath = after_sep_body
                        .chars()
                        .next()
                        .map(|c| !c.is_whitespace() && !is_hard_path_delimiter(c))
                        .unwrap_or(false);
                    if looks_like_subpath {
                        return idx;
                    }
                    return end_at_first_ws.unwrap_or(idx);
                }
            }
            return end_at_first_ws.unwrap_or(idx);
        }

        if is_hard_path_delimiter(ch) {
            return end_at_first_ws.unwrap_or(idx);
        }

        if ch == ' ' {
            if end_at_first_ws.is_none() {
                end_at_first_ws = Some(idx);
            }
            space_count += 1;
            if space_count > 2 {
                return end_at_first_ws.unwrap_or(idx);
            }
        } else if ch.is_whitespace() {
            return end_at_first_ws.unwrap_or(idx);
        }

        idx += ch.len_utf8();
    }

    end_at_first_ws.unwrap_or(idx)
}

fn match_windows_path_sep(s: &str) -> Option<usize> {
    if s.starts_with("\\\\") {
        Some(2)
    } else if s.starts_with('\\') || s.starts_with('/') {
        Some(1)
    } else {
        None
    }
}

fn redact_windows_user_paths(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        let can_start = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if can_start
            && i + 2 < bytes.len()
            && bytes[i].is_ascii_alphabetic()
            && bytes[i + 1] == b':'
        {
            if let Some(sep1_len) = match_windows_path_sep(&input[i + 2..]) {
                let after_sep1 = i + 2 + sep1_len;
                if after_sep1 + 5 < bytes.len()
                    && bytes[after_sep1..after_sep1 + 5].eq_ignore_ascii_case(b"users")
                {
                    let after_users = after_sep1 + 5;
                    if let Some(sep2_len) = match_windows_path_sep(&input[after_users..]) {
                        let user_start = after_users + sep2_len;
                        let user_len = scan_username_len(&input[user_start..], true);
                        if user_len > 0 {
                            out.push_str("%USERPROFILE%");
                            i = user_start + user_len;
                            continue;
                        }
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_unix_user_paths(input: &str) -> String {
    const PREFIXES: &[&str] = &["/Users/", "/home/"];
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        let can_start = i == 0
            || !(bytes[i - 1].is_ascii_alphanumeric()
                || matches!(bytes[i - 1], b'.' | b'-' | b'_'));

        let mut matched_end = None;
        if can_start {
            for prefix in PREFIXES {
                if input[i..].starts_with(prefix) {
                    let user_start = i + prefix.len();
                    let user_len = scan_username_len(&input[user_start..], false);
                    if user_len > 0 {
                        matched_end = Some(user_start + user_len);
                        break;
                    }
                }
            }
        }

        if let Some(end) = matched_end {
            out.push_str("$HOME");
            i = end;
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }

    out
}

pub fn github_token_path(data_dir: &Path) -> PathBuf {
    data_dir.join(GITHUB_TOKEN_FILENAME)
}

pub fn mask_github_token(token: &str) -> String {
    const KNOWN_PREFIXES: &[&str] = &["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"];
    let trimmed = token.trim();
    for prefix in KNOWN_PREFIXES {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            let chars: Vec<char> = rest.chars().collect();
            if chars.len() >= 8 {
                let tail: String = chars[chars.len() - 4..].iter().collect();
                return format!("{}****{}", prefix, tail);
            }
            return format!("{}****", prefix);
        }
    }

    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() >= 12 {
        let head: String = chars[..4].iter().collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{}****{}", head, tail)
    } else {
        "****".to_string()
    }
}

pub fn save_github_token(data_dir: &Path, token: &str) -> Result<GithubTokenStatus, PlatformError> {
    let trimmed = token.trim();
    let path = github_token_path(data_dir);

    if trimmed.is_empty() {
        if path.exists() {
            fs::remove_file(&path)?;
        }
        return Ok(GithubTokenStatus {
            configured: false,
            masked_preview: None,
        });
    }

    if trimmed.chars().any(char::is_whitespace) {
        return Err(PlatformError::Storage(
            "GitHub Token 格式无效：不能包含空格或换行符".to_string(),
        ));
    }

    fs::create_dir_all(data_dir)?;
    fs::write(&path, trimmed)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }

    Ok(GithubTokenStatus {
        configured: true,
        masked_preview: Some(mask_github_token(trimmed)),
    })
}

pub fn load_github_token(data_dir: &Path) -> Option<String> {
    let path = github_token_path(data_dir);
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn get_github_token_status(data_dir: &Path) -> GithubTokenStatus {
    match load_github_token(data_dir) {
        Some(token) => GithubTokenStatus {
            configured: true,
            masked_preview: Some(mask_github_token(&token)),
        },
        None => GithubTokenStatus {
            configured: false,
            masked_preview: None,
        },
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn format_filename_timestamp(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1000) as i64;
    let millis = epoch_ms % 1000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!(
        "{:04}{:02}{:02}_{:02}{:02}{:02}_{:03}",
        year, month, day, hour, minute, second, millis
    )
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + input.len() / 3);
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
        }
    }
    out
}

fn build_github_issue_url_raw(
    owner: &str,
    repo: &str,
    title: &str,
    labels: &[String],
    body: &str,
) -> String {
    let labels_joined = labels.join(",");
    format!(
        "https://github.com/{}/{}/issues/new?title={}&labels={}&body={}",
        owner,
        repo,
        percent_encode(title),
        percent_encode(&labels_joined),
        percent_encode(body),
    )
}

fn truncate_utf8_to_encoded_budget(text: &str, max_encoded_len: usize) -> String {
    let mut used = 0usize;
    let mut end_byte = 0usize;
    for ch in text.chars() {
        let mut buf = [0u8; 4];
        let encoded_bytes = ch.encode_utf8(&mut buf).as_bytes();
        let ch_encoded_len: usize = encoded_bytes
            .iter()
            .map(|&b| {
                if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
                    1
                } else {
                    3
                }
            })
            .sum();
        if used + ch_encoded_len > max_encoded_len {
            break;
        }
        used += ch_encoded_len;
        end_byte += ch.len_utf8();
    }
    text[..end_byte].to_string()
}

pub fn build_diagnostic_markdown(
    input: &DiagnosticIssueInput,
    ctx: &DiagnosticContext<'_>,
) -> Result<DiagnosticDraft, PlatformError> {
    let normalized_category = match input.category.trim().to_ascii_lowercase().as_str() {
        "enhancement" | "feature" => "enhancement",
        _ => "bug",
    };
    let category_display = if normalized_category == "enhancement" {
        "Feature / Enhancement"
    } else {
        "Bug Report"
    };
    let labels = vec![normalized_category.to_string()];

    let raw_title = input.title.trim();
    let title = if raw_title.is_empty() {
        if normalized_category == "enhancement" {
            "[Feature] SkyDuet 功能建议".to_string()
        } else {
            "[Bug] SkyDuet 问题反馈".to_string()
        }
    } else {
        redact_sensitive_text(raw_title)
    };

    let module_label = if input.module.trim().is_empty() {
        "General".to_string()
    } else {
        redact_sensitive_text(input.module.trim())
    };
    let description_text = if input.description.trim().is_empty() {
        "（未填写详细描述）".to_string()
    } else {
        redact_sensitive_text(input.description.trim())
    };

    let log_slice = if ctx.recent_logs.len() > MAX_DIAGNOSTIC_LOG_LINES {
        &ctx.recent_logs[ctx.recent_logs.len() - MAX_DIAGNOSTIC_LOG_LINES..]
    } else {
        ctx.recent_logs
    };
    let redacted_logs: Vec<String> = log_slice.iter().map(|l| redact_sensitive_text(l)).collect();
    let redacted_log_lines = redacted_logs.len();

    let env_section = format!(
        "## Feedback Summary\n\
         - **Category**: `{}`\n\
         - **Module**: `{}`\n\
         \n\
         ## Description\n\
         {}\n\
         \n\
         ## Environment & Diagnostics\n\
         - **OS / Arch**: `{} / {}`\n\
         - **SkyDuet Version**: `v{}`\n\
         - **Keybind Preset (15-key / 8-key)**: `{}` (`15-key: {}`, `8-key: {}`)\n\
         - **Sync Offset / Sustain Gap**: `{} ms` / `{} ms`\n\
         - **AI Offline Transcriber**: installed=`{}`, demucs=`{}`, basicPitch=`{}`, onnx=`{}`, ffmpeg=`{}`, gpu=`{}`\n\
         - **AI Status Note**: {}\n",
        category_display,
        module_label,
        description_text,
        std::env::consts::OS,
        std::env::consts::ARCH,
        ctx.app_version,
        ctx.settings.keybind_preset_name,
        ctx.settings.keys_15.join(" "),
        ctx.settings.keys_8.join(" "),
        ctx.settings.sync.user_offset_ms,
        ctx.settings.sync.sustain_release_gap_ms,
        ctx.ai_status.installed,
        ctx.ai_status.has_demucs,
        ctx.ai_status.has_basic_pitch,
        ctx.ai_status.has_onnx,
        ctx.ai_status.has_ffmpeg,
        ctx.ai_status.gpu_available,
        ctx.ai_status.message,
    );

    let log_block = if redacted_logs.is_empty() {
        "<details>\n<summary>skyduet.log (redacted)</summary>\n\n```log\n(no log lines recorded)\n```\n\n</details>\n"
            .to_string()
    } else {
        format!(
            "<details>\n<summary>skyduet.log (redacted)</summary>\n\n```log\n{}\n```\n\n</details>\n",
            redacted_logs.join("\n")
        )
    };

    let full_markdown_raw = format!("{}\n{}", env_section, log_block);
    // Final full-document redaction pass to guarantee zero leakage
    let body_markdown = redact_sensitive_text(&full_markdown_raw);

    let diag_dir = ctx.data_dir.join("diagnostics");
    fs::create_dir_all(&diag_dir)?;
    let filename = format!(
        "diagnostic_{}.md",
        format_filename_timestamp(now_epoch_ms())
    );
    let saved_path = diag_dir.join(&filename);
    fs::write(&saved_path, &body_markdown)?;
    let saved_report_path = saved_path.to_string_lossy().to_string();

    let full_url = build_github_issue_url_raw(
        DEFAULT_GITHUB_OWNER,
        DEFAULT_GITHUB_REPO,
        &title,
        &labels,
        &body_markdown,
    );

    let github_new_issue_url = if full_url.len() <= MAX_GITHUB_NEW_ISSUE_URL_LEN {
        full_url
    } else {
        let truncation_note = format!(
            "\n> Note: URL 长度超过限制，已截断完整日志。请直接粘贴本地已脱敏诊断文件：`diagnostics/{}`（共 {} 行脱敏日志）。\n",
            filename, redacted_log_lines
        );
        let url_prefix = build_github_issue_url_raw(
            DEFAULT_GITHUB_OWNER,
            DEFAULT_GITHUB_REPO,
            &title,
            &labels,
            "",
        );
        let base_body = redact_sensitive_text(&format!("{}{}", env_section, truncation_note));
        let candidate = build_github_issue_url_raw(
            DEFAULT_GITHUB_OWNER,
            DEFAULT_GITHUB_REPO,
            &title,
            &labels,
            &base_body,
        );
        if candidate.len() <= MAX_GITHUB_NEW_ISSUE_URL_LEN {
            candidate
        } else {
            let note_encoded_len = percent_encode(&truncation_note).len();
            let remaining_budget = MAX_GITHUB_NEW_ISSUE_URL_LEN
                .saturating_sub(url_prefix.len())
                .saturating_sub(note_encoded_len);
            let env_redacted = redact_sensitive_text(&env_section);
            let truncated_head = truncate_utf8_to_encoded_budget(&env_redacted, remaining_budget);
            let final_body = format!("{}{}", truncated_head, truncation_note);
            build_github_issue_url_raw(
                DEFAULT_GITHUB_OWNER,
                DEFAULT_GITHUB_REPO,
                &title,
                &labels,
                &final_body,
            )
        }
    };

    Ok(DiagnosticDraft {
        title,
        body_markdown,
        labels,
        github_new_issue_url,
        saved_report_path,
        redacted_log_lines,
    })
}

#[derive(Debug, Deserialize)]
struct GithubCreateIssueResponse {
    number: u64,
    html_url: String,
}

#[derive(Debug, Deserialize)]
struct GithubErrorResponse {
    message: Option<String>,
}

pub fn submit_github_issue(
    token: &str,
    owner: &str,
    repo: &str,
    draft: &DiagnosticDraft,
) -> Result<SubmittedIssueResult, PlatformError> {
    let trimmed_token = token.trim();
    if trimmed_token.is_empty() {
        return Err(PlatformError::Storage(
            "GitHub Token 不能为空，请先配置 Personal Access Token".to_string(),
        ));
    }
    if draft.title.trim().is_empty() {
        return Err(PlatformError::Storage("Issue 标题不能为空".to_string()));
    }

    let endpoint = format!("https://api.github.com/repos/{}/{}/issues", owner, repo);
    let payload = serde_json::json!({
        "title": draft.title,
        "body": draft.body_markdown,
        "labels": draft.labels,
    });

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(20))
        .build();

    let response = agent
        .post(&endpoint)
        .set("Authorization", &format!("Bearer {}", trimmed_token))
        .set("User-Agent", "SkyDuet-Desktop")
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28")
        .send_json(payload);

    match response {
        Ok(resp) => {
            let parsed: GithubCreateIssueResponse = resp.into_json().map_err(|e| {
                PlatformError::Io(std::io::Error::other(format!(
                    "解析 GitHub API 响应失败: {}",
                    redact_sensitive_text(&e.to_string())
                )))
            })?;
            Ok(SubmittedIssueResult {
                number: parsed.number,
                html_url: parsed.html_url,
            })
        }
        Err(ureq::Error::Status(status, resp)) => {
            let raw_body = resp.into_string().unwrap_or_default();
            let detail = serde_json::from_str::<GithubErrorResponse>(&raw_body)
                .ok()
                .and_then(|e| e.message)
                .filter(|m| !m.trim().is_empty())
                .unwrap_or_else(|| format!("HTTP {}", status));
            let safe_detail = redact_sensitive_text(&detail);
            let hint = match status {
                401 => "Token 无效或已过期，请检查并重新保存 GitHub Token",
                403 => "Token 权限不足（需要 Issues: Read and write 或 public_repo 权限）或触发速率限制",
                404 => "目标仓库不存在或当前 Token 无权访问",
                422 => "GitHub 校验失败，请检查标题、正文或标签内容",
                _ => "GitHub API 返回异常状态码",
            };
            Err(PlatformError::Io(std::io::Error::other(format!(
                "提交 GitHub Issue 失败 (HTTP {}): {} ({})",
                status, hint, safe_detail
            ))))
        }
        Err(ureq::Error::Transport(transport)) => {
            Err(PlatformError::Io(std::io::Error::other(format!(
                "无法连接 GitHub API: {}",
                redact_sensitive_text(&transport.to_string())
            ))))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_tmp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "skyduet_diag_test_{}_{}_{}",
            name,
            std::process::id(),
            now_epoch_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn sample_ai_status() -> AiTranscriberStatus {
        AiTranscriberStatus {
            installed: true,
            installing: false,
            busy: false,
            python_path: Some(
                "/Users/alice/Library/Application Support/SkyDuet/python".to_string(),
            ),
            uv_path: None,
            script_dir: "/Users/alice/Library/Application Support/SkyDuet/ai_transcriber"
                .to_string(),
            runtime_dir: "/Users/alice/Library/Application Support/SkyDuet-AI".to_string(),
            disk_usage_bytes: 0,
            has_demucs: true,
            has_basic_pitch: true,
            has_onnx: true,
            has_ffmpeg: false,
            gpu_available: false,
            message: "Ready at /Users/alice/ai_transcriber".to_string(),
        }
    }

    #[test]
    fn test_redact_windows_paths_all_variants() {
        let input = r#"open C:\Users\Alice\AppData\Roaming\SkyDuet and c:\users\Bob\Desktop and D:/Users/Carol/Music and "C:\\Users\\Dave\\skyduet.log""#;
        let out = redact_sensitive_text(input);
        assert_eq!(
            out,
            r#"open %USERPROFILE%\AppData\Roaming\SkyDuet and %USERPROFILE%\Desktop and %USERPROFILE%/Music and "%USERPROFILE%\\skyduet.log""#
        );
        assert!(!out.contains("Alice"));
        assert!(!out.contains("Bob"));
        assert!(!out.contains("Carol"));
        assert!(!out.contains("Dave"));
    }

    #[test]
    fn test_redact_windows_mixed_slash_paths() {
        let input = r#"a=C:\Users/Alice/AppData b=C:/Users\Bob\file.log c=D:\\Users/Carol_1/test d=C:/Users\\Dave/docs e=C:\Users/John Doe\AppData f=C:/Users\张三/Music url=https://example.com/Users/public"#;
        let out = redact_sensitive_text(input);
        assert_eq!(
            out,
            r#"a=%USERPROFILE%/AppData b=%USERPROFILE%\file.log c=%USERPROFILE%/test d=%USERPROFILE%/docs e=%USERPROFILE%\AppData f=%USERPROFILE%/Music url=https://example.com/Users/public"#
        );
        assert!(!out.contains("Alice"));
        assert!(!out.contains("Bob"));
        assert!(!out.contains("Carol_1"));
        assert!(!out.contains("Dave"));
        assert!(!out.contains("John"));
        assert!(!out.contains("Doe"));
        assert!(!out.contains("张三"));
        assert!(out.contains("https://example.com/Users/public"));
    }

    #[test]
    fn test_redact_windows_username_with_spaces_and_unicode() {
        let input = r#"data_dir=C:\Users\John Doe\AppData\Roaming\SkyDuet, other=C:\Users\张三\Documents\test.mid"#;
        let out = redact_sensitive_text(input);
        assert_eq!(
            out,
            r#"data_dir=%USERPROFILE%\AppData\Roaming\SkyDuet, other=%USERPROFILE%\Documents\test.mid"#
        );
        assert!(!out.contains("John"));
        assert!(!out.contains("Doe"));
        assert!(!out.contains("张三"));
    }

    #[test]
    fn test_redact_macos_and_linux_home_paths_without_corrupting_urls() {
        let input = "mac=/Users/alice/Library/Logs/skyduet.log linux=/home/dev_user/.local/share/skyduet url=https://api.github.com/users/alice homeurl=https://example.com/home/index";
        let out = redact_sensitive_text(input);
        assert_eq!(
            out,
            "mac=$HOME/Library/Logs/skyduet.log linux=$HOME/.local/share/skyduet url=https://api.github.com/users/alice homeurl=https://example.com/home/index"
        );
        assert!(!out.contains("/Users/alice"));
        assert!(!out.contains("/home/dev_user"));
    }

    #[test]
    fn test_redact_github_and_bearer_tokens() {
        let input = "classic=ghp_AbCdEf1234567890 oauth=gho_ZyXwVu9876543210 pat=github_pat_11ABCDEF_0123456789abcdef header=Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig bearer_gh=bearer ghp_Secret999";
        let out = redact_sensitive_text(input);
        assert_eq!(
            out,
            "classic=[REDACTED_TOKEN] oauth=[REDACTED_TOKEN] pat=[REDACTED_TOKEN] header=Authorization: [REDACTED_TOKEN] bearer_gh=[REDACTED_TOKEN]"
        );
        assert!(!out.contains("ghp_"));
        assert!(!out.contains("gho_"));
        assert!(!out.contains("github_pat_"));
        assert!(!out.contains("eyJhbGci"));
    }

    #[test]
    fn test_github_token_storage_lifecycle_and_masking() {
        let dir = unique_tmp_dir("token");

        let initial = get_github_token_status(&dir);
        assert!(!initial.configured);
        assert!(initial.masked_preview.is_none());
        assert!(load_github_token(&dir).is_none());

        let token = "github_pat_11ABCDEF0123456789abcd";
        let saved = save_github_token(&dir, token).unwrap();
        assert!(saved.configured);
        assert_eq!(saved.masked_preview.as_deref(), Some("github_pat_****abcd"));
        assert!(github_token_path(&dir).exists());
        assert_eq!(load_github_token(&dir).as_deref(), Some(token));
        // Never touches settings.json
        assert!(!dir.join("settings.json").exists());

        // Clearing with empty string deletes secret file
        let cleared = save_github_token(&dir, "   ").unwrap();
        assert!(!cleared.configured);
        assert!(cleared.masked_preview.is_none());
        assert!(!github_token_path(&dir).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_build_diagnostic_markdown_redacts_saves_and_guards_url_length() {
        let dir = unique_tmp_dir("draft");
        let settings = AppSettings::default();
        let ai_status = sample_ai_status();

        // Create 180 long log lines with sensitive paths and tokens to test both 150-line cap & 6000-char URL guard
        let logs: Vec<String> = (0..180)
            .map(|i| {
                format!(
                    "[2026-12-26 12:00:{:02}.000Z] [INFO] line #{:03} path=C:\\Users\\SecretWin\\AppData\\SkyDuet mac=/Users/SecretMac/work tok=ghp_SuperSecretToken{:04} padding_payload_0123456789abcdef",
                    i % 60,
                    i,
                    i
                )
            })
            .collect();

        let input = DiagnosticIssueInput {
            title: "Crash when opening /Users/SecretMac/demo.mid".to_string(),
            category: "bug".to_string(),
            module: "Workbench".to_string(),
            description: "Failed with Bearer secret_jwt_token_xyz on C:\\Users\\SecretWin\\a.mid"
                .to_string(),
        };

        let ctx = DiagnosticContext {
            data_dir: &dir,
            app_version: "0.1.0",
            settings: &settings,
            ai_status: &ai_status,
            recent_logs: &logs,
        };

        let draft = build_diagnostic_markdown(&input, &ctx).unwrap();
        assert_eq!(draft.redacted_log_lines, 150);
        assert_eq!(draft.labels, vec!["bug".to_string()]);
        assert!(!draft.title.contains("SecretMac"));
        assert!(!draft.body_markdown.contains("SecretWin"));
        assert!(!draft.body_markdown.contains("SecretMac"));
        assert!(!draft.body_markdown.contains("alice"));
        assert!(!draft.body_markdown.contains("ghp_"));
        assert!(!draft.body_markdown.contains("secret_jwt_token_xyz"));
        assert!(draft
            .body_markdown
            .contains("<details>\n<summary>skyduet.log (redacted)</summary>"));
        assert!(draft.body_markdown.contains("line #179"));
        assert!(!draft.body_markdown.contains("line #000")); // only last 150 lines

        // Saved diagnostic file exists and matches body_markdown
        let saved_content = fs::read_to_string(&draft.saved_report_path).unwrap();
        assert_eq!(saved_content, draft.body_markdown);

        // URL length guard <= 6000 while full body_markdown stays complete
        assert!(draft
            .github_new_issue_url
            .starts_with("https://github.com/Chimelight/sky-duet/issues/new?"));
        assert!(
            draft.github_new_issue_url.len() <= MAX_GITHUB_NEW_ISSUE_URL_LEN,
            "URL len {} exceeded {}",
            draft.github_new_issue_url.len(),
            MAX_GITHUB_NEW_ISSUE_URL_LEN
        );
        assert!(draft.body_markdown.len() > MAX_GITHUB_NEW_ISSUE_URL_LEN);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_submit_github_issue_rejects_empty_token_without_network() {
        let draft = DiagnosticDraft {
            title: "Test".to_string(),
            body_markdown: "Body".to_string(),
            labels: vec!["bug".to_string()],
            github_new_issue_url: "https://github.com/Chimelight/sky-duet/issues/new".to_string(),
            saved_report_path: String::new(),
            redacted_log_lines: 0,
        };
        let err = submit_github_issue("   ", DEFAULT_GITHUB_OWNER, DEFAULT_GITHUB_REPO, &draft)
            .unwrap_err();
        assert!(err.to_string().contains("Token"));
    }
}
