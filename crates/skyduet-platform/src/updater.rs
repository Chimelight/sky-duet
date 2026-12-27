use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const RELEASES_PER_PAGE: usize = 50;
pub const MAX_RELEASE_PAGES: usize = 3;
pub const RELEASES_API_URL: &str =
    "https://api.github.com/repos/Chimelight/sky-duet/releases?per_page=50";

pub fn releases_page_url(page: usize) -> String {
    format!("{}&page={}", RELEASES_API_URL, page.max(1))
}

const ALLOWED_ASSET_URL_PREFIXES: &[&str] = &[
    "https://github.com/Chimelight/sky-duet/",
    "https://objects.githubusercontent.com/",
    "https://release-assets.githubusercontent.com/",
];

const MAX_CHECKSUMS_BYTES: u64 = 256 * 1024;
const MAX_REDIRECTS: usize = 5;
const DOWNLOAD_CHUNK_SIZE: usize = 64 * 1024;
const PROGRESS_REPORT_BYTE_INTERVAL: u64 = 256 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum UpdateAssetKind {
    Installer,
    Portable,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAssetInfo {
    pub name: String,
    pub download_url: String,
    pub size_bytes: u64,
    pub kind: UpdateAssetKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub is_prerelease: bool,
    pub release_name: String,
    pub release_notes: String,
    pub release_url: String,
    pub published_at: String,
    pub installer_asset: Option<UpdateAssetInfo>,
    pub portable_asset: Option<UpdateAssetInfo>,
    pub sha256sums_url: Option<String>,
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub stage: String,
    pub percent: u8,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub message: String,
    pub saved_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreReleaseIdent {
    Numeric(u64),
    AlphaNum(String),
}

impl Ord for PreReleaseIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (PreReleaseIdent::Numeric(a), PreReleaseIdent::Numeric(b)) => a.cmp(b),
            (PreReleaseIdent::AlphaNum(a), PreReleaseIdent::AlphaNum(b)) => a.cmp(b),
            // SemVer 2.0 §11.4.3: Numeric identifiers always have lower precedence than non-numeric.
            (PreReleaseIdent::Numeric(_), PreReleaseIdent::AlphaNum(_)) => Ordering::Less,
            (PreReleaseIdent::AlphaNum(_), PreReleaseIdent::Numeric(_)) => Ordering::Greater,
        }
    }
}

impl PartialOrd for PreReleaseIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre: Vec<PreReleaseIdent>,
}

impl SemVer {
    pub fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        self.major
            .cmp(&other.major)
            .then_with(|| self.minor.cmp(&other.minor))
            .then_with(|| self.patch.cmp(&other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                // SemVer 2.0 §11.3: Normal version has higher precedence than pre-release.
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                // SemVer 2.0 §11.4: Compare dot-separated identifiers left-to-right;
                // a larger set of pre-release fields has higher precedence if all preceding match.
                (false, false) => {
                    for (a, b) in self.pre.iter().zip(other.pre.iter()) {
                        let ord = a.cmp(b);
                        if ord != Ordering::Equal {
                            return ord;
                        }
                    }
                    self.pre.len().cmp(&other.pre.len())
                }
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

pub fn normalize_version_string(input: &str) -> String {
    let trimmed = input.trim();
    trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed)
        .to_string()
}

pub fn parse_semver(input: &str) -> Result<SemVer, String> {
    let stripped = normalize_version_string(input);
    if stripped.is_empty() {
        return Err("版本号不能为空".to_string());
    }

    // Strip optional +build metadata (ignored in SemVer 2.0 precedence)
    let without_build = stripped.split('+').next().unwrap_or("");
    let (core_part, pre_part) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    };

    let core_nums: Vec<&str> = core_part.split('.').collect();
    if core_nums.len() != 3 {
        return Err(format!("无效的 SemVer 版本号: {}", input));
    }

    let parse_u64 = |s: &str| -> Result<u64, String> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("无效的 SemVer 数字段 '{}' (版本: {})", s, input));
        }
        s.parse::<u64>()
            .map_err(|_| format!("版本号数值溢出: {}", input))
    };

    let major = parse_u64(core_nums[0])?;
    let minor = parse_u64(core_nums[1])?;
    let patch = parse_u64(core_nums[2])?;

    let mut pre = Vec::new();
    if let Some(pre_str) = pre_part {
        if pre_str.is_empty() {
            return Err(format!("预发布标识不能为空: {}", input));
        }
        for seg in pre_str.split('.') {
            if seg.is_empty() {
                return Err(format!("预发布标识包含空分段: {}", input));
            }
            if !seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                return Err(format!("预发布标识包含非法字符 '{}': {}", seg, input));
            }
            if seg.bytes().all(|b| b.is_ascii_digit()) {
                let num = seg
                    .parse::<u64>()
                    .map_err(|_| format!("预发布数值溢出: {}", input))?;
                pre.push(PreReleaseIdent::Numeric(num));
            } else {
                pre.push(PreReleaseIdent::AlphaNum(seg.to_string()));
            }
        }
    }

    Ok(SemVer {
        major,
        minor,
        patch,
        pre,
    })
}

pub fn compare_semver(a: &str, b: &str) -> Result<Ordering, String> {
    let va = parse_semver(a)?;
    let vb = parse_semver(b)?;
    Ok(va.cmp(&vb))
}

pub fn validate_release_asset_url(url: &str) -> Result<(), String> {
    if url.is_empty() {
        return Err("下载地址不能为空".to_string());
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("下载地址包含非法的控制字符或空白符".to_string());
    }
    for prefix in ALLOWED_ASSET_URL_PREFIXES {
        if url.starts_with(prefix) && url.len() > prefix.len() {
            return Ok(());
        }
    }
    Err(format!(
        "出于安全限制，拒绝访问非白名单域名的更新地址: {}",
        url
    ))
}

pub fn validate_asset_filename(asset_name: &str) -> Result<(), String> {
    if asset_name.is_empty() || asset_name != asset_name.trim() {
        return Err("更新包文件名不能为空或包含首尾空白".to_string());
    }
    if asset_name == "." || asset_name == ".." || asset_name.contains("..") {
        return Err(format!("更新包文件名包含非法路径跳转: {}", asset_name));
    }
    if asset_name.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
            )
    }) {
        return Err(format!("更新包文件名包含非法字符: {}", asset_name));
    }
    let mut components = Path::new(asset_name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => Err(format!("更新包文件名必须是单段安全文件名: {}", asset_name)),
    }
}

#[derive(Debug, Deserialize)]
struct GithubReleaseDto {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAssetDto>,
}

#[derive(Debug, Deserialize)]
struct GithubAssetDto {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

fn now_utc_iso8601() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400);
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
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, month, day, hour, minute, second
    )
}

fn has_downloadable_asset(assets: &[GithubAssetDto]) -> bool {
    assets.iter().any(|asset| {
        let lower = asset.name.to_ascii_lowercase();
        lower.ends_with(".exe") || lower.ends_with(".zip")
    })
}

fn has_next_release_page(link_header: Option<&str>, page_len: usize) -> bool {
    if page_len < RELEASES_PER_PAGE {
        return false;
    }
    match link_header {
        Some(header) => header
            .split(',')
            .any(|part| part.to_ascii_lowercase().contains("rel=\"next\"")),
        None => true,
    }
}

fn select_best_release_in_page(
    raw_json: &str,
    include_prereleases: bool,
    best: &mut Option<(SemVer, GithubReleaseDto)>,
) -> Result<usize, String> {
    let releases: Vec<GithubReleaseDto> = serde_json::from_str(raw_json)
        .map_err(|e| format!("解析 GitHub Releases JSON 失败: {}", e))?;
    let page_len = releases.len();

    for release in releases {
        if release.draft || release.assets.is_empty() || !has_downloadable_asset(&release.assets) {
            continue;
        }
        let Ok(ver) = parse_semver(&release.tag_name) else {
            continue;
        };
        let is_pre = release.prerelease || ver.is_prerelease();
        if !include_prereleases && is_pre {
            continue;
        }
        let should_replace = match best {
            None => true,
            Some((best_ver, _)) => ver > *best_ver,
        };
        if should_replace {
            *best = Some((ver, release));
        }
    }

    Ok(page_len)
}

fn build_update_check_result(
    best: Option<(SemVer, GithubReleaseDto)>,
    current_ver: &SemVer,
    normalized_current: String,
    checked_at: String,
) -> UpdateCheckResult {
    let Some((best_ver, release)) = best else {
        return UpdateCheckResult {
            current_version: normalized_current.clone(),
            latest_version: normalized_current,
            has_update: false,
            is_prerelease: false,
            release_name: String::new(),
            release_notes: String::new(),
            release_url: String::new(),
            published_at: String::new(),
            installer_asset: None,
            portable_asset: None,
            sha256sums_url: None,
            checked_at,
        };
    };

    let mut installer_exact: Option<UpdateAssetInfo> = None;
    let mut installer_fallback: Option<UpdateAssetInfo> = None;
    let mut portable_exact: Option<UpdateAssetInfo> = None;
    let mut portable_fallback: Option<UpdateAssetInfo> = None;
    let mut sha256sums_url: Option<String> = None;

    for asset in release.assets {
        let lower = asset.name.to_ascii_lowercase();
        if lower == "sha256sums.txt" {
            sha256sums_url = Some(asset.browser_download_url);
            continue;
        }
        if lower.ends_with("-setup.exe") {
            if installer_exact.is_none() {
                installer_exact = Some(UpdateAssetInfo {
                    name: asset.name,
                    download_url: asset.browser_download_url,
                    size_bytes: asset.size,
                    kind: UpdateAssetKind::Installer,
                });
            }
        } else if lower.ends_with(".exe") {
            if installer_fallback.is_none() {
                installer_fallback = Some(UpdateAssetInfo {
                    name: asset.name,
                    download_url: asset.browser_download_url,
                    size_bytes: asset.size,
                    kind: UpdateAssetKind::Installer,
                });
            }
        } else if lower.ends_with("-portable.zip") {
            if portable_exact.is_none() {
                portable_exact = Some(UpdateAssetInfo {
                    name: asset.name,
                    download_url: asset.browser_download_url,
                    size_bytes: asset.size,
                    kind: UpdateAssetKind::Portable,
                });
            }
        } else if lower.ends_with(".zip") && portable_fallback.is_none() {
            portable_fallback = Some(UpdateAssetInfo {
                name: asset.name,
                download_url: asset.browser_download_url,
                size_bytes: asset.size,
                kind: UpdateAssetKind::Portable,
            });
        }
    }

    let latest_version = normalize_version_string(&release.tag_name);
    let has_update = best_ver > *current_ver;
    let is_prerelease = release.prerelease || best_ver.is_prerelease();
    let release_name = release
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&release.tag_name)
        .to_string();

    UpdateCheckResult {
        current_version: normalized_current,
        latest_version,
        has_update,
        is_prerelease,
        release_name,
        release_notes: release.body.unwrap_or_default(),
        release_url: release.html_url,
        published_at: release.published_at.unwrap_or_default(),
        installer_asset: installer_exact.or(installer_fallback),
        portable_asset: portable_exact.or(portable_fallback),
        sha256sums_url,
        checked_at,
    }
}

fn select_latest_release_across_pages_with_links<F>(
    current_version: &str,
    include_prereleases: bool,
    max_pages: usize,
    mut fetch_page: F,
) -> Result<UpdateCheckResult, String>
where
    F: FnMut(usize) -> Result<(String, Option<String>), String>,
{
    let current_ver = parse_semver(current_version)?;
    let normalized_current = normalize_version_string(current_version);
    let checked_at = now_utc_iso8601();
    let page_limit = max_pages.clamp(1, MAX_RELEASE_PAGES);

    let mut best: Option<(SemVer, GithubReleaseDto)> = None;

    for page in 1..=page_limit {
        let (raw_json, link_header) = fetch_page(page)?;
        let page_len = select_best_release_in_page(&raw_json, include_prereleases, &mut best)?;
        if best.is_some() || !has_next_release_page(link_header.as_deref(), page_len) {
            break;
        }
    }

    Ok(build_update_check_result(
        best,
        &current_ver,
        normalized_current,
        checked_at,
    ))
}

pub fn select_latest_release_across_pages<F>(
    current_version: &str,
    include_prereleases: bool,
    max_pages: usize,
    mut fetch_page: F,
) -> Result<UpdateCheckResult, String>
where
    F: FnMut(usize) -> Result<String, String>,
{
    select_latest_release_across_pages_with_links(
        current_version,
        include_prereleases,
        max_pages,
        |page| fetch_page(page).map(|json| (json, None)),
    )
}

pub fn select_latest_release_from_json(
    raw_json: &str,
    current_version: &str,
    include_prereleases: bool,
) -> Result<UpdateCheckResult, String> {
    select_latest_release_across_pages(current_version, include_prereleases, 1, |_| {
        Ok(raw_json.to_string())
    })
}

pub fn check_for_updates(
    current_version: &str,
    include_prereleases: bool,
) -> Result<UpdateCheckResult, String> {
    // Validate current_version early before issuing any network call
    parse_semver(current_version)?;
    let normalized_current = normalize_version_string(current_version);
    let user_agent = format!("SkyDuet/{}", normalized_current);

    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(12))
        .build();

    select_latest_release_across_pages_with_links(
        current_version,
        include_prereleases,
        MAX_RELEASE_PAGES,
        |page| {
            let url = releases_page_url(page);
            let response = agent
                .get(&url)
                .set("User-Agent", &user_agent)
                .set("Accept", "application/vnd.github+json")
                .set("X-GitHub-Api-Version", "2022-11-28")
                .call();

            match response {
                Ok(resp) => {
                    let link_header = resp.header("link").map(ToString::to_string);
                    let body = resp
                        .into_string()
                        .map_err(|e| format!("读取 GitHub Releases 响应内容失败: {}", e))?;
                    Ok((body, link_header))
                }
                Err(ureq::Error::Status(status, _)) => {
                    let hint = match status {
                        403 | 429 => "GitHub API 访问频率受限，请稍后再试",
                        404 => "未找到对应的 GitHub 仓库或发布记录",
                        _ => "GitHub API 返回异常状态码",
                    };
                    Err(format!("检查更新失败 (HTTP {}): {}", status, hint))
                }
                Err(ureq::Error::Transport(err)) => {
                    Err(format!("无法连接 GitHub Releases API: {}", err))
                }
            }
        },
    )
}

pub fn parse_sha256sums(content: &str, target_filename: &str) -> Option<String> {
    let target = target_filename.trim();
    if target.is_empty() {
        return None;
    }

    let cleaned = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut case_insensitive_match: Option<String> = None;

    for raw_line in cleaned.lines() {
        let line = raw_line.trim_start_matches('\u{feff}').trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }

        let mut split_idx = None;
        for (idx, ch) in line.char_indices() {
            if ch.is_ascii_whitespace() {
                split_idx = Some(idx);
                break;
            }
        }
        let sep = split_idx?;
        let hash = &line[..sep];
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }

        let mut name_part = line[sep..].trim_start();
        if let Some(stripped) = name_part.strip_prefix('*') {
            name_part = stripped;
        }
        let name_part = name_part.trim();
        if name_part.is_empty() {
            continue;
        }

        let basename = name_part.rsplit(['/', '\\']).next().unwrap_or(name_part);
        if basename == target {
            return Some(hash.to_ascii_lowercase());
        }
        if case_insensitive_match.is_none() && basename.eq_ignore_ascii_case(target) {
            case_insensitive_match = Some(hash.to_ascii_lowercase());
        }
    }

    case_insensitive_match
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn http_get_allowlisted(
    initial_url: &str,
    user_agent: &str,
    timeout_connect: Duration,
    timeout_read: Duration,
) -> Result<ureq::Response, String> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(timeout_connect)
        .timeout_read(timeout_read)
        .build();

    let mut current_url = initial_url.to_string();
    for _ in 0..=MAX_REDIRECTS {
        validate_release_asset_url(&current_url)?;
        let resp = agent.get(&current_url).set("User-Agent", user_agent).call();

        match resp {
            Ok(r) => {
                let status = r.status();
                if matches!(status, 301 | 302 | 303 | 307 | 308) {
                    let location = r
                        .header("location")
                        .ok_or_else(|| format!("重定向响应缺少 Location 头 (HTTP {})", status))?;
                    validate_release_asset_url(location)?;
                    current_url = location.to_string();
                    continue;
                }
                return Ok(r);
            }
            Err(ureq::Error::Status(status, _)) => {
                return Err(format!("下载请求失败 (HTTP {})", status));
            }
            Err(ureq::Error::Transport(err)) => {
                return Err(format!("下载网络连接失败: {}", err));
            }
        }
    }

    Err("下载重定向次数过多，已中止".to_string())
}

pub(crate) fn stream_download_and_verify<R, F>(
    mut reader: R,
    total_bytes: u64,
    expected_sha256: &str,
    data_dir: &Path,
    asset_name: &str,
    cancel_flag: &AtomicBool,
    on_progress: &mut F,
) -> Result<PathBuf, String>
where
    R: Read,
    F: FnMut(UpdateProgressEvent),
{
    validate_asset_filename(asset_name)?;
    let expected_lower = expected_sha256.trim().to_ascii_lowercase();
    if expected_lower.len() != 64 || !expected_lower.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("期望的 SHA-256 哈希格式无效".to_string());
    }

    let updates_dir = data_dir.join("updates");
    fs::create_dir_all(&updates_dir).map_err(|e| format!("创建更新目录失败: {}", e))?;

    let part_path = updates_dir.join(format!("{}.part", asset_name));
    let final_path = updates_dir.join(asset_name);

    let mut file = File::create(&part_path).map_err(|e| format!("创建临时下载文件失败: {}", e))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; DOWNLOAD_CHUNK_SIZE];
    let mut downloaded: u64 = 0;
    let mut last_reported_bytes: u64 = 0;
    let mut last_reported_percent: u8 = 0;

    on_progress(UpdateProgressEvent {
        stage: "downloading".to_string(),
        percent: 0,
        downloaded_bytes: 0,
        total_bytes,
        message: format!("正在下载 {}...", asset_name),
        saved_path: None,
    });

    loop {
        if cancel_flag.load(AtomicOrdering::Relaxed) {
            drop(file);
            let _ = fs::remove_file(&part_path);
            return Err("更新下载已取消".to_string());
        }

        let n = match reader.read(&mut buf) {
            Ok(n) => n,
            Err(e) => {
                drop(file);
                let _ = fs::remove_file(&part_path);
                return Err(format!("读取更新数据流失败: {}", e));
            }
        };

        if n == 0 {
            break;
        }

        if let Err(e) = file.write_all(&buf[..n]) {
            drop(file);
            let _ = fs::remove_file(&part_path);
            return Err(format!("写入临时更新文件失败: {}", e));
        }

        hasher.update(&buf[..n]);
        downloaded = downloaded.saturating_add(n as u64);

        let percent = downloaded
            .saturating_mul(100)
            .checked_div(total_bytes)
            .map(|p| p.min(99) as u8)
            .unwrap_or(0);

        if percent > last_reported_percent
            || downloaded.saturating_sub(last_reported_bytes) >= PROGRESS_REPORT_BYTE_INTERVAL
        {
            last_reported_percent = percent;
            last_reported_bytes = downloaded;
            on_progress(UpdateProgressEvent {
                stage: "downloading".to_string(),
                percent,
                downloaded_bytes: downloaded,
                total_bytes,
                message: format!("正在下载 {}...", asset_name),
                saved_path: None,
            });
        }
    }

    if let Err(e) = file.flush() {
        drop(file);
        let _ = fs::remove_file(&part_path);
        return Err(format!("刷新临时更新文件失败: {}", e));
    }
    drop(file);

    if cancel_flag.load(AtomicOrdering::Relaxed) {
        let _ = fs::remove_file(&part_path);
        return Err("更新下载已取消".to_string());
    }

    let reported_total = if total_bytes > 0 {
        total_bytes
    } else {
        downloaded
    };
    on_progress(UpdateProgressEvent {
        stage: "verifying".to_string(),
        percent: 99,
        downloaded_bytes: downloaded,
        total_bytes: reported_total,
        message: "正在校验安装包 SHA-256 哈希...".to_string(),
        saved_path: None,
    });

    let actual_hex = hex_encode_lower(&hasher.finalize());
    if actual_hex != expected_lower {
        let _ = fs::remove_file(&part_path);
        return Err(format!(
            "SHA-256 校验失败，已删除损坏或被篡改的临时文件（期望: {}，实际: {}）",
            expected_lower, actual_hex
        ));
    }

    if let Err(first_err) = fs::rename(&part_path, &final_path) {
        // Windows rename fails if destination already exists; remove old destination and retry.
        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
            if let Err(retry_err) = fs::rename(&part_path, &final_path) {
                let _ = fs::remove_file(&part_path);
                return Err(format!("保存已校验更新包失败: {}", retry_err));
            }
        } else {
            let _ = fs::remove_file(&part_path);
            return Err(format!("保存已校验更新包失败: {}", first_err));
        }
    }

    Ok(final_path)
}

pub fn download_and_verify_update<F>(
    data_dir: &Path,
    asset_name: &str,
    download_url: &str,
    sha256sums_url: &str,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<PathBuf, String>
where
    F: FnMut(UpdateProgressEvent),
{
    validate_asset_filename(asset_name)?;
    validate_release_asset_url(download_url)?;
    if sha256sums_url.trim().is_empty() {
        return Err("缺少 SHA256SUMS.txt 校验文件地址，拒绝下载未校验的安装包".to_string());
    }
    validate_release_asset_url(sha256sums_url)?;

    if cancel_flag.load(AtomicOrdering::Relaxed) {
        return Err("更新下载已取消".to_string());
    }

    let user_agent = format!("SkyDuet/{}", env!("CARGO_PKG_VERSION"));

    on_progress(UpdateProgressEvent {
        stage: "fetching_checksums".to_string(),
        percent: 0,
        downloaded_bytes: 0,
        total_bytes: 0,
        message: "正在获取 SHA256SUMS.txt 校验清单...".to_string(),
        saved_path: None,
    });

    let sums_resp = http_get_allowlisted(
        sha256sums_url,
        &user_agent,
        Duration::from_secs(12),
        Duration::from_secs(15),
    )
    .map_err(|e| format!("获取 SHA256SUMS.txt 失败: {}", e))?;

    let mut sums_bytes = Vec::new();
    sums_resp
        .into_reader()
        .take(MAX_CHECKSUMS_BYTES + 1)
        .read_to_end(&mut sums_bytes)
        .map_err(|e| format!("读取 SHA256SUMS.txt 失败: {}", e))?;
    if sums_bytes.len() as u64 > MAX_CHECKSUMS_BYTES {
        return Err("SHA256SUMS.txt 文件体积异常过大，已拒绝处理".to_string());
    }
    let sums_text = String::from_utf8(sums_bytes)
        .map_err(|_| "SHA256SUMS.txt 不是有效的 UTF-8 文本".to_string())?;

    let expected_hash = parse_sha256sums(&sums_text, asset_name).ok_or_else(|| {
        format!(
            "SHA256SUMS.txt 中未找到 {} 对应的 SHA-256 校验记录，拒绝继续下载",
            asset_name
        )
    })?;

    if cancel_flag.load(AtomicOrdering::Relaxed) {
        return Err("更新下载已取消".to_string());
    }

    let asset_resp = http_get_allowlisted(
        download_url,
        &user_agent,
        Duration::from_secs(15),
        Duration::from_secs(30),
    )
    .map_err(|e| format!("请求更新包失败: {}", e))?;

    let total_bytes = asset_resp
        .header("content-length")
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(0);

    stream_download_and_verify(
        asset_resp.into_reader(),
        total_bytes,
        &expected_hash,
        data_dir,
        asset_name,
        cancel_flag,
        &mut on_progress,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn unique_tmp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("skyduet_updater_test_{}_{}", tag, nanos));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn test_semver_precedence_and_edge_cases() {
        let chain = [
            "0.1.0",
            "0.2.0-alpha.1",
            "0.2.0-alpha.2",
            "0.2.0-alpha.10",
            "0.2.0-beta.1",
            "0.2.0-rc.1",
            "0.2.0",
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta",
            "1.0.0-beta.2",
            "1.0.0-beta.11",
            "1.0.0-rc.1",
            "1.0.0",
        ];

        for window in chain.windows(2) {
            let lower = window[0];
            let higher = window[1];
            assert_eq!(
                compare_semver(higher, lower).unwrap(),
                Ordering::Greater,
                "expected {} > {}",
                higher,
                lower
            );
            assert_eq!(
                compare_semver(lower, higher).unwrap(),
                Ordering::Less,
                "expected {} < {}",
                lower,
                higher
            );
        }

        // Leading 'v'/'V' and '+build' metadata must be normalized/ignored
        assert_eq!(
            compare_semver("v0.2.0-alpha.2+build.99", "0.2.0-alpha.2").unwrap(),
            Ordering::Equal
        );
        assert_eq!(
            compare_semver("V0.2.0+win.x64", "0.2.0").unwrap(),
            Ordering::Equal
        );
        assert_eq!(
            compare_semver("v0.2.0-alpha.10", "v0.2.0-alpha.2").unwrap(),
            Ordering::Greater
        );

        // Numeric pre-release identifier < alphanumeric identifier per SemVer 2.0 §11.4.3
        assert_eq!(
            compare_semver("0.2.0-1", "0.2.0-alpha").unwrap(),
            Ordering::Less
        );

        // Invalid versions rejected
        assert!(parse_semver("").is_err());
        assert!(parse_semver("0.2").is_err());
        assert!(parse_semver("v0.2.0-").is_err());
        assert!(parse_semver("0.2.0-alpha..1").is_err());
        assert!(parse_semver("abc.def.ghi").is_err());
    }

    #[test]
    fn test_validate_release_asset_url_allowlist() {
        // Allowed URLs
        assert!(validate_release_asset_url(
            "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0-alpha.1/SkyDuet-v0.2.0-alpha.1-win-x64-setup.exe"
        )
        .is_ok());
        assert!(validate_release_asset_url(
            "https://objects.githubusercontent.com/github-production-release-asset-2e65be/file.exe?X-Amz-Signature=abc"
        )
        .is_ok());
        assert!(validate_release_asset_url(
            "https://release-assets.githubusercontent.com/github-production-release-asset-2e65be/SHA256SUMS.txt"
        )
        .is_ok());

        // Blocked URLs: wrong host, wrong repo, http, whitespace, control chars
        assert!(validate_release_asset_url(
            "http://github.com/Chimelight/sky-duet/releases/download/v0.2.0/file.exe"
        )
        .is_err());
        assert!(validate_release_asset_url(
            "https://github.com/OtherUser/sky-duet/releases/download/v0.2.0/file.exe"
        )
        .is_err());
        assert!(validate_release_asset_url(
            "https://github.com.evil.com/Chimelight/sky-duet/file.exe"
        )
        .is_err());
        assert!(validate_release_asset_url("https://example.com/setup.exe").is_err());
        assert!(validate_release_asset_url(
            "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0/file.exe\n--evil"
        )
        .is_err());
        assert!(validate_release_asset_url(
            " https://github.com/Chimelight/sky-duet/releases/download/v0.2.0/file.exe"
        )
        .is_err());
        assert!(validate_release_asset_url(
            "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0/file\t.exe"
        )
        .is_err());
        assert!(validate_release_asset_url("https://github.com/Chimelight/sky-duet/").is_err());
    }

    #[test]
    fn test_validate_asset_filename_blocks_traversal() {
        assert!(validate_asset_filename("SkyDuet-v0.2.0-alpha.1-win-x64-setup.exe").is_ok());
        assert!(validate_asset_filename("SkyDuet-v0.2.0-win-x64-portable.zip").is_ok());

        assert!(validate_asset_filename("").is_err());
        assert!(validate_asset_filename("..").is_err());
        assert!(validate_asset_filename("../evil.exe").is_err());
        assert!(validate_asset_filename("sub/evil.exe").is_err());
        assert!(validate_asset_filename("sub\\evil.exe").is_err());
        assert!(validate_asset_filename("evil\n.exe").is_err());
        assert!(validate_asset_filename("C:evil.exe").is_err());
    }

    #[test]
    fn test_parse_sha256sums_formats_and_bom() {
        let h1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let h2 = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
        let h3 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

        let content = format!(
            "\u{feff}# generated sums\r\n\
             {h1}  SkyDuet-v0.2.0-win-x64-setup.exe\r\n\
             {h2} *./SkyDuet-v0.2.0-win-x64-portable.zip\n\
             {h3}  release-assets/SkyDuet-v0.2.0-alpha.10-win-x64-setup.exe\n\
             not_a_valid_hash  broken.exe\n"
        );

        assert_eq!(
            parse_sha256sums(&content, "SkyDuet-v0.2.0-win-x64-setup.exe"),
            Some(h1.to_string())
        );
        assert_eq!(
            parse_sha256sums(&content, "SkyDuet-v0.2.0-win-x64-portable.zip"),
            Some(h2.to_ascii_lowercase())
        );
        assert_eq!(
            parse_sha256sums(&content, "SkyDuet-v0.2.0-alpha.10-win-x64-setup.exe"),
            Some(h3.to_string())
        );
        assert_eq!(parse_sha256sums(&content, "broken.exe"), None);
        assert_eq!(parse_sha256sums(&content, "missing.exe"), None);
    }

    #[test]
    fn test_select_latest_release_from_json_filters_draft_and_prerelease() {
        let raw_json = r#"[
            {
                "tag_name": "v0.3.0",
                "name": "Draft Release",
                "body": "secret draft",
                "html_url": "https://github.com/Chimelight/sky-duet/releases/tag/v0.3.0",
                "draft": true,
                "prerelease": false,
                "published_at": "2026-05-01T00:00:00Z",
                "assets": []
            },
            {
                "tag_name": "v0.2.0-alpha.2",
                "name": "SkyDuet v0.2.0-alpha.2",
                "body": "older alpha",
                "html_url": "https://github.com/Chimelight/sky-duet/releases/tag/v0.2.0-alpha.2",
                "draft": false,
                "prerelease": true,
                "published_at": "2026-04-01T00:00:00Z",
                "assets": []
            },
            {
                "tag_name": "v0.2.0-alpha.10",
                "name": "SkyDuet v0.2.0-alpha.10",
                "body": "newer alpha notes",
                "html_url": "https://github.com/Chimelight/sky-duet/releases/tag/v0.2.0-alpha.10",
                "draft": false,
                "prerelease": true,
                "published_at": "2026-04-10T12:00:00Z",
                "assets": [
                    {
                        "name": "SkyDuet-v0.2.0-alpha.10-win-x64-setup.exe",
                        "browser_download_url": "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0-alpha.10/SkyDuet-v0.2.0-alpha.10-win-x64-setup.exe",
                        "size": 12345678
                    },
                    {
                        "name": "SkyDuet-v0.2.0-alpha.10-win-x64-portable.zip",
                        "browser_download_url": "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0-alpha.10/SkyDuet-v0.2.0-alpha.10-win-x64-portable.zip",
                        "size": 9876543
                    },
                    {
                        "name": "sha256sums.txt",
                        "browser_download_url": "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0-alpha.10/SHA256SUMS.txt",
                        "size": 256
                    }
                ]
            },
            {
                "tag_name": "v0.1.5",
                "name": "SkyDuet v0.1.5",
                "body": "stable notes",
                "html_url": "https://github.com/Chimelight/sky-duet/releases/tag/v0.1.5",
                "draft": false,
                "prerelease": false,
                "published_at": "2026-03-15T08:00:00Z",
                "assets": [
                    {
                        "name": "SkyDuet-v0.1.5-win-x64-setup.exe",
                        "browser_download_url": "https://github.com/Chimelight/sky-duet/releases/download/v0.1.5/SkyDuet-v0.1.5-win-x64-setup.exe",
                        "size": 11111111
                    }
                ]
            }
        ]"#;

        // With prereleases included: picks v0.2.0-alpha.10 (ignores draft v0.3.0, beats alpha.2 and 0.1.5)
        let res_pre = select_latest_release_from_json(raw_json, "0.2.0-alpha.2", true).unwrap();
        assert_eq!(res_pre.current_version, "0.2.0-alpha.2");
        assert_eq!(res_pre.latest_version, "0.2.0-alpha.10");
        assert!(res_pre.has_update);
        assert!(res_pre.is_prerelease);
        assert_eq!(res_pre.release_name, "SkyDuet v0.2.0-alpha.10");
        assert_eq!(res_pre.release_notes, "newer alpha notes");
        assert_eq!(
            res_pre.installer_asset.as_ref().map(|a| a.kind),
            Some(UpdateAssetKind::Installer)
        );
        assert_eq!(
            res_pre.portable_asset.as_ref().map(|a| a.kind),
            Some(UpdateAssetKind::Portable)
        );
        assert!(res_pre.sha256sums_url.is_some());

        // With prereleases excluded: picks v0.1.5
        let res_stable = select_latest_release_from_json(raw_json, "0.1.0", false).unwrap();
        assert_eq!(res_stable.latest_version, "0.1.5");
        assert!(res_stable.has_update);
        assert!(!res_stable.is_prerelease);
        assert!(res_stable.installer_asset.is_some());
        assert!(res_stable.portable_asset.is_none());

        // Already up to date against stable
        let res_same = select_latest_release_from_json(raw_json, "0.1.5", false).unwrap();
        assert!(!res_same.has_update);

        // No eligible releases at all -> returns graceful empty result without error
        let only_draft = r#"[{"tag_name": "v0.9.0", "draft": true, "prerelease": false, "html_url": "", "assets": []}]"#;
        let res_empty = select_latest_release_from_json(only_draft, "0.1.0", false).unwrap();
        assert!(!res_empty.has_update);
        assert_eq!(res_empty.latest_version, "0.1.0");
        assert_eq!(res_empty.release_name, "");
        assert!(res_empty.installer_asset.is_none());
    }

    #[test]
    fn test_releases_api_url_per_page_50_and_skips_empty_asset_releases() {
        assert!(
            RELEASES_API_URL.contains("per_page=50"),
            "RELEASES_API_URL must fetch at least 50 releases to look past prerelease bursts: {}",
            RELEASES_API_URL
        );

        let mut items: Vec<serde_json::Value> = Vec::new();
        // 1. Published stable release with empty assets (e.g. CI upload incomplete) -> MUST be skipped
        items.push(serde_json::json!({
            "tag_name": "v0.5.0",
            "name": "SkyDuet v0.5.0 (empty assets)",
            "body": "broken publish",
            "html_url": "https://github.com/Chimelight/sky-duet/releases/tag/v0.5.0",
            "draft": false,
            "prerelease": false,
            "published_at": "2026-12-27T00:00:00Z",
            "assets": []
        }));
        // 2. Published stable release with ONLY SHA256SUMS.txt (no installer/zip) -> MUST be skipped
        items.push(serde_json::json!({
            "tag_name": "v0.4.5",
            "name": "SkyDuet v0.4.5 (sums only)",
            "body": "incomplete upload",
            "html_url": "https://github.com/Chimelight/sky-duet/releases/tag/v0.4.5",
            "draft": false,
            "prerelease": false,
            "published_at": "2026-12-26T00:00:00Z",
            "assets": [
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": "https://github.com/Chimelight/sky-duet/releases/download/v0.4.5/SHA256SUMS.txt",
                    "size": 128
                }
            ]
        }));
        // 3. 20 prereleases (more than old per_page=15 limit)
        for i in (1..=20).rev() {
            items.push(serde_json::json!({
                "tag_name": format!("v0.4.0-alpha.{}", i),
                "name": format!("SkyDuet v0.4.0-alpha.{}", i),
                "body": "prerelease notes",
                "html_url": format!("https://github.com/Chimelight/sky-duet/releases/tag/v0.4.0-alpha.{}", i),
                "draft": false,
                "prerelease": true,
                "published_at": "2026-12-20T00:00:00Z",
                "assets": [
                    {
                        "name": format!("SkyDuet-v0.4.0-alpha.{}-win-x64-setup.exe", i),
                        "browser_download_url": format!("https://github.com/Chimelight/sky-duet/releases/download/v0.4.0-alpha.{}/SkyDuet-v0.4.0-alpha.{}-win-x64-setup.exe", i, i),
                        "size": 10000000
                    }
                ]
            }));
        }
        // 4. Valid stable release at index 22 (past the old 15-entry window)
        items.push(serde_json::json!({
            "tag_name": "v0.2.5",
            "name": "SkyDuet v0.2.5",
            "body": "stable release notes",
            "html_url": "https://github.com/Chimelight/sky-duet/releases/tag/v0.2.5",
            "draft": false,
            "prerelease": false,
            "published_at": "2026-11-01T00:00:00Z",
            "assets": [
                {
                    "name": "SkyDuet-v0.2.5-win-x64-setup.exe",
                    "browser_download_url": "https://github.com/Chimelight/sky-duet/releases/download/v0.2.5/SkyDuet-v0.2.5-win-x64-setup.exe",
                    "size": 12000000
                },
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": "https://github.com/Chimelight/sky-duet/releases/download/v0.2.5/SHA256SUMS.txt",
                    "size": 256
                }
            ]
        }));

        let raw_json = serde_json::to_string(&items).unwrap();

        // Stable channel: skips empty-asset v0.5.0/v0.4.5 and 20 prereleases, finds v0.2.5
        let stable = select_latest_release_from_json(&raw_json, "0.1.0", false).unwrap();
        assert_eq!(stable.latest_version, "0.2.5");
        assert!(stable.has_update);
        assert!(!stable.is_prerelease);
        assert!(stable.installer_asset.is_some());
        assert!(stable.sha256sums_url.is_some());

        // Prerelease channel: still skips empty-asset v0.5.0/v0.4.5, picks v0.4.0-alpha.20
        let pre = select_latest_release_from_json(&raw_json, "0.1.0", true).unwrap();
        assert_eq!(pre.latest_version, "0.4.0-alpha.20");
        assert!(pre.has_update);
        assert!(pre.is_prerelease);
        assert!(pre.installer_asset.is_some());
    }

    #[test]
    fn test_stream_download_and_verify_success_tamper_and_cancel() {
        let dir = unique_tmp_dir("verify");
        let payload = vec![0x5Au8; 300 * 1024]; // 300KB (> 256KB progress interval)
        let valid_hash = hex_encode_lower(&Sha256::digest(&payload));

        // 1. Valid download passes verification and atomically renames to final path
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let saved = stream_download_and_verify(
            Cursor::new(payload.clone()),
            payload.len() as u64,
            &valid_hash,
            &dir,
            "SkyDuet-v0.2.0-win-x64-setup.exe",
            &cancel,
            &mut |ev| events.push(ev),
        )
        .expect("valid payload must verify");

        assert_eq!(
            saved,
            dir.join("updates").join("SkyDuet-v0.2.0-win-x64-setup.exe")
        );
        assert!(saved.is_file());
        assert!(!dir
            .join("updates")
            .join("SkyDuet-v0.2.0-win-x64-setup.exe.part")
            .exists());
        assert_eq!(fs::read(&saved).unwrap(), payload);
        assert!(events.iter().any(|e| e.stage == "downloading"));
        assert!(events.iter().any(|e| e.stage == "verifying"));
        assert!(events
            .iter()
            .filter(|e| e.stage == "downloading")
            .all(|e| e.percent <= 99));

        // 2. Tampered payload fails SHA-256 verification and cleans up .part file
        let mut tampered = payload.clone();
        tampered[1024] ^= 0xFF;
        let tamper_err = stream_download_and_verify(
            Cursor::new(tampered),
            payload.len() as u64,
            &valid_hash,
            &dir,
            "SkyDuet-v0.2.0-tampered-setup.exe",
            &cancel,
            &mut |_| {},
        )
        .unwrap_err();
        assert!(tamper_err.contains("SHA-256"));
        assert!(!dir
            .join("updates")
            .join("SkyDuet-v0.2.0-tampered-setup.exe.part")
            .exists());
        assert!(!dir
            .join("updates")
            .join("SkyDuet-v0.2.0-tampered-setup.exe")
            .exists());

        // 3. Cancellation aborts and cleans up .part file
        cancel.store(true, AtomicOrdering::Relaxed);
        let cancel_err = stream_download_and_verify(
            Cursor::new(payload.clone()),
            payload.len() as u64,
            &valid_hash,
            &dir,
            "SkyDuet-v0.2.0-cancelled-setup.exe",
            &cancel,
            &mut |_| {},
        )
        .unwrap_err();
        assert!(cancel_err.contains("取消"));
        assert!(!dir
            .join("updates")
            .join("SkyDuet-v0.2.0-cancelled-setup.exe.part")
            .exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_download_and_verify_rejects_missing_checksums_url_or_unlisted_domain() {
        let dir = unique_tmp_dir("reject");
        let cancel = AtomicBool::new(false);

        let err_empty_sums = download_and_verify_update(
            &dir,
            "SkyDuet-v0.2.0-win-x64-setup.exe",
            "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0/SkyDuet-v0.2.0-win-x64-setup.exe",
            "",
            &cancel,
            |_| {},
        )
        .unwrap_err();
        assert!(err_empty_sums.contains("SHA256SUMS.txt"));

        let err_bad_host = download_and_verify_update(
            &dir,
            "SkyDuet-v0.2.0-win-x64-setup.exe",
            "https://evil.example.com/setup.exe",
            "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0/SHA256SUMS.txt",
            &cancel,
            |_| {},
        )
        .unwrap_err();
        assert!(err_bad_host.contains("白名单"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_updater_types_camel_case_wire_contract() {
        let result = UpdateCheckResult {
            current_version: "0.1.0".to_string(),
            latest_version: "0.2.0-alpha.2".to_string(),
            has_update: true,
            is_prerelease: true,
            release_name: "SkyDuet v0.2.0-alpha.2".to_string(),
            release_notes: "Changelog".to_string(),
            release_url: "https://github.com/Chimelight/sky-duet/releases/tag/v0.2.0-alpha.2"
                .to_string(),
            published_at: "2026-04-10T12:00:00Z".to_string(),
            installer_asset: Some(UpdateAssetInfo {
                name: "SkyDuet-v0.2.0-alpha.2-win-x64-setup.exe".to_string(),
                download_url: "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0-alpha.2/SkyDuet-v0.2.0-alpha.2-win-x64-setup.exe".to_string(),
                size_bytes: 12345,
                kind: UpdateAssetKind::Installer,
            }),
            portable_asset: Some(UpdateAssetInfo {
                name: "SkyDuet-v0.2.0-alpha.2-win-x64-portable.zip".to_string(),
                download_url: "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0-alpha.2/SkyDuet-v0.2.0-alpha.2-win-x64-portable.zip".to_string(),
                size_bytes: 6789,
                kind: UpdateAssetKind::Portable,
            }),
            sha256sums_url: Some("https://github.com/Chimelight/sky-duet/releases/download/v0.2.0-alpha.2/SHA256SUMS.txt".to_string()),
            checked_at: "2026-04-10T12:05:00Z".to_string(),
        };

        let val = serde_json::to_value(&result).unwrap();
        assert_eq!(val["currentVersion"], "0.1.0");
        assert_eq!(val["latestVersion"], "0.2.0-alpha.2");
        assert_eq!(val["hasUpdate"], true);
        assert_eq!(val["isPrerelease"], true);
        assert_eq!(val["releaseName"], "SkyDuet v0.2.0-alpha.2");
        assert_eq!(val["releaseNotes"], "Changelog");
        assert_eq!(val["publishedAt"], "2026-04-10T12:00:00Z");
        assert_eq!(val["installerAsset"]["kind"], "installer");
        assert_eq!(val["installerAsset"]["sizeBytes"], 12345);
        assert_eq!(val["portableAsset"]["kind"], "portable");
        assert_eq!(val["portableAsset"]["downloadUrl"], "https://github.com/Chimelight/sky-duet/releases/download/v0.2.0-alpha.2/SkyDuet-v0.2.0-alpha.2-win-x64-portable.zip");
        assert!(val["sha256sumsUrl"].is_string());
        assert_eq!(val["checkedAt"], "2026-04-10T12:05:00Z");

        let ev = UpdateProgressEvent {
            stage: "downloading".to_string(),
            percent: 42,
            downloaded_bytes: 100,
            total_bytes: 238,
            message: "Downloading...".to_string(),
            saved_path: None,
        };
        let ev_val = serde_json::to_value(&ev).unwrap();
        assert_eq!(ev_val["stage"], "downloading");
        assert_eq!(ev_val["percent"], 42);
        assert_eq!(ev_val["downloadedBytes"], 100);
        assert_eq!(ev_val["totalBytes"], 238);
        assert!(ev_val["savedPath"].is_null());
    }

    #[test]
    fn test_select_latest_release_across_pages_finds_stable_past_100_prereleases_and_bounds_pages()
    {
        let make_release = |tag: &str, prerelease: bool| {
            serde_json::json!({
                "tag_name": tag,
                "name": format!("SkyDuet {}", tag),
                "body": format!("notes for {}", tag),
                "html_url": format!("https://github.com/Chimelight/sky-duet/releases/tag/{}", tag),
                "draft": false,
                "prerelease": prerelease,
                "published_at": "2026-12-27T00:00:00Z",
                "assets": [
                    {
                        "name": format!("SkyDuet-{}-win-x64-setup.exe", tag),
                        "browser_download_url": format!("https://github.com/Chimelight/sky-duet/releases/download/{}/SkyDuet-{}-win-x64-setup.exe", tag, tag),
                        "size": 12000000
                    }
                ]
            })
        };

        let make_prerelease_page = |start: usize, count: usize| -> String {
            let items: Vec<serde_json::Value> = (0..count)
                .map(|i| make_release(&format!("v0.4.0-alpha.{}", start - i), true))
                .collect();
            serde_json::to_string(&items).unwrap()
        };

        // 1. Page 1 & Page 2 are full (50 prereleases each = 100 prereleases), Page 3 has stable v0.2.5
        let page1 = make_prerelease_page(200, RELEASES_PER_PAGE);
        let page2 = make_prerelease_page(150, RELEASES_PER_PAGE);
        let mut page3_items: Vec<serde_json::Value> = (0..5)
            .map(|i| make_release(&format!("v0.4.0-alpha.{}", 100 - i), true))
            .collect();
        page3_items.push(make_release("v0.2.5", false));
        let page3 = serde_json::to_string(&page3_items).unwrap();

        let mut fetched_pages = Vec::new();
        let res_page3 =
            select_latest_release_across_pages("0.1.0", false, MAX_RELEASE_PAGES, |page| {
                fetched_pages.push(page);
                match page {
                    1 => Ok(page1.clone()),
                    2 => Ok(page2.clone()),
                    3 => Ok(page3.clone()),
                    _ => unreachable!("must never fetch beyond MAX_RELEASE_PAGES"),
                }
            })
            .unwrap();
        assert_eq!(fetched_pages, vec![1, 2, 3]);
        assert_eq!(res_page3.latest_version, "0.2.5");
        assert!(res_page3.has_update);
        assert!(!res_page3.is_prerelease);

        // 2. Stops early at Page 2 when a matching stable release is found on Page 2 (never fetches Page 3)
        let mut page2_with_stable: Vec<serde_json::Value> = (0..RELEASES_PER_PAGE - 1)
            .map(|i| make_release(&format!("v0.4.0-alpha.{}", 150 - i), true))
            .collect();
        page2_with_stable.push(make_release("v0.2.4", false));
        let page2_with_stable_json = serde_json::to_string(&page2_with_stable).unwrap();

        let mut fetched_early = Vec::new();
        let res_page2 =
            select_latest_release_across_pages("0.1.0", false, MAX_RELEASE_PAGES, |page| {
                fetched_early.push(page);
                match page {
                    1 => Ok(page1.clone()),
                    2 => Ok(page2_with_stable_json.clone()),
                    _ => panic!("must stop as soon as page 2 finds a matching stable release"),
                }
            })
            .unwrap();
        assert_eq!(fetched_early, vec![1, 2]);
        assert_eq!(res_page2.latest_version, "0.2.4");

        // 3. Stops early when a page returns fewer than RELEASES_PER_PAGE entries
        let short_page1 = make_prerelease_page(20, 12);
        let mut fetched_short = Vec::new();
        let res_short =
            select_latest_release_across_pages("0.1.0", false, MAX_RELEASE_PAGES, |page| {
                fetched_short.push(page);
                match page {
                    1 => Ok(short_page1.clone()),
                    _ => panic!("must stop when page 1 has < RELEASES_PER_PAGE releases"),
                }
            })
            .unwrap();
        assert_eq!(fetched_short, vec![1]);
        assert!(!res_short.has_update);

        // 4. Hard upper bound: even if max_pages > MAX_RELEASE_PAGES and all pages are full prereleases,
        //    never fetches more than MAX_RELEASE_PAGES (3) pages.
        let mut fetched_bounded = Vec::new();
        let res_bounded = select_latest_release_across_pages("0.1.0", false, 10, |page| {
            fetched_bounded.push(page);
            Ok(make_prerelease_page(300 - page * 50, RELEASES_PER_PAGE))
        })
        .unwrap();
        assert_eq!(fetched_bounded, vec![1, 2, 3]);
        assert!(!res_bounded.has_update);

        // 5. Link header without rel="next" stops pagination immediately without unnecessary page 2
        let mut fetched_link = Vec::new();
        let res_link = select_latest_release_across_pages_with_links(
            "0.1.0",
            false,
            MAX_RELEASE_PAGES,
            |page| {
                fetched_link.push(page);
                Ok((
                    page1.clone(),
                    Some(
                        r#"<https://api.github.com/repos/Chimelight/sky-duet/releases?per_page=50&page=1>; rel="last""#
                            .to_string(),
                    ),
                ))
            },
        )
        .unwrap();
        assert_eq!(fetched_link, vec![1]);
        assert!(!res_link.has_update);
        assert_eq!(releases_page_url(2), format!("{}&page=2", RELEASES_API_URL));
    }
}
