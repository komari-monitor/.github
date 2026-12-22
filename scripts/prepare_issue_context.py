"""Prepare an offline, read-only context bundle for centralized issue triage.

Fetches target issue metadata, human/bot comments, recent & keyword-similar
historical issues (for duplicate detection), latest releases, recent commits,
optional repo guide, and allowlisted GitHub attachment screenshots.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

IMAGE_MAGIC = (
    (b"\x89PNG\r\n\x1a\n", "png"),
    (b"\xff\xd8\xff", "jpg"),
    (b"GIF87a", "gif"),
    (b"GIF89a", "gif"),
)

INITIAL_IMAGE_HOSTS = {
    "user-images.githubusercontent.com",
    "private-user-images.githubusercontent.com",
}

REDIRECT_IMAGE_HOSTS = INITIAL_IMAGE_HOSTS | {
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
}

S3_ASSET_HOST_RE = re.compile(
    r"^github-production-user-asset-[a-z0-9]+\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com$"
)

MARKDOWN_IMG_RE = re.compile(r"!\[[^\]]*]\((https://[^)\s]+)(?:\s+[\"'][^\"']*[\"'])?\)")
HTML_IMG_RE = re.compile(r"<img\b[^>]*\bsrc=[\"'](https://[^\"'\s]+)[\"'][^>]*>", re.IGNORECASE)

ISSUE_REF_RE = re.compile(r"(?<![A-Za-z0-9/])#([1-9][0-9]{0,6})\b")
ISSUE_URL_REF_RE = re.compile(r"https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/issues/([1-9][0-9]{0,6})\b")

STOP_TERMS = {
    "bug", "feature", "question", "help", "error", "issue", "the", "and", "for", "with",
    "that", "this", "from", "not", "can", "when", "how", "why", "what", "does", "have",
    "support", "add", "fix", "建议", "希望", "支持", "问题", "请问", "使用", "无法", "不能",
    "报错", "功能", "优化", "需要", "新增", "一个", "目前", "现在", "出现", "导致", "相关",
    "具体", "参考", "讨论", "关于", "是否", "如何", "怎么", "可以", "自定义",
}


def is_allowed_initial_image_url(url: str) -> bool:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname:
        return False
    host = parsed.hostname.lower()
    if host in INITIAL_IMAGE_HOSTS:
        return True
    if host == "github.com" and parsed.path.startswith("/user-attachments/assets/"):
        return True
    return False


def is_allowed_redirect_url(url: str) -> bool:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname:
        return False
    host = parsed.hostname.lower()
    if host in REDIRECT_IMAGE_HOSTS or S3_ASSET_HOST_RE.match(host):
        return True
    if is_allowed_initial_image_url(url):
        return True
    return False


def detect_image_extension(data: bytes) -> str | None:
    for magic, ext in IMAGE_MAGIC:
        if data.startswith(magic):
            return ext
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


class SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        if not is_allowed_redirect_url(resolved):
            raise urllib.error.URLError(f"Blocked redirect to untrusted host: {resolved}")
        return super().redirect_request(req, fp, code, msg, headers, resolved)


def extract_image_urls(texts: list[str], limit: int = 4) -> list[str]:
    seen: set[str] = set()
    urls: list[str] = []
    for text in texts:
        if not text:
            continue
        for pattern in (MARKDOWN_IMG_RE, HTML_IMG_RE):
            for match in pattern.finditer(text):
                url = match.group(1).strip()
                if url in seen or not is_allowed_initial_image_url(url):
                    continue
                seen.add(url)
                urls.append(url)
                if len(urls) >= limit:
                    return urls
    return urls


def extract_referenced_issue_numbers(
    texts: list[str],
    owner: str,
    repo_name: str,
    target_number: int,
    limit: int = 8,
) -> list[int]:
    seen: set[int] = {target_number}
    nums: list[int] = []
    for text in texts:
        if not text:
            continue
        for match in ISSUE_REF_RE.finditer(text):
            num = int(match.group(1))
            if num not in seen:
                seen.add(num)
                nums.append(num)
                if len(nums) >= limit:
                    return nums
        for match in ISSUE_URL_REF_RE.finditer(text):
            if match.group(1).lower() == owner.lower() and match.group(2).lower() == repo_name.lower():
                num = int(match.group(3))
                if num not in seen:
                    seen.add(num)
                    nums.append(num)
                    if len(nums) >= limit:
                        return nums
    return nums


def extract_keywords(title: str, max_terms: int = 4) -> list[str]:
    cleaned = re.sub(r"\[(?:BUG|FEATURE|QUESTION|ENHANCEMENT|DOCS)\]", " ", title, flags=re.IGNORECASE)
    # Split CJK runs on common particles so phrases like "paas平台读取不到具体的配置" become useful terms.
    cleaned = re.sub(r"[的了时在到和与或及把被按向对将从给]+", " ", cleaned)
    raw_tokens = re.findall(r"[A-Za-z0-9_.-]{3,}|[\u4e00-\u9fff]{2,}", cleaned)
    seen: set[str] = set()
    terms: list[str] = []
    for token in raw_tokens:
        norm = token.lower().strip("._-")
        if not norm or norm in STOP_TERMS or norm in seen:
            continue
        if re.fullmatch(r"[\u4e00-\u9fff]+", norm) and len(norm) > 4:
            # Take two shorter slices (head + tail 2-4 chars) for better search recall.
            candidates = [norm[:4], norm[:2], norm[-2:]]
        else:
            candidates = [norm[:24]]
        for cand in candidates:
            if len(cand) < 2 or cand in STOP_TERMS or cand in seen:
                continue
            seen.add(cand)
            terms.append(cand)
            if len(terms) >= max_terms:
                return terms
    return terms


def select_comment_window(
    comments: list[dict],
    head: int = 5,
    tail: int = 25,
) -> tuple[list[dict], bool]:
    """Keep the opening context and the newest replies for long threads."""
    limit = head + tail
    if len(comments) <= limit:
        return comments, False
    head_slice = comments[:head]
    tail_slice = comments[-tail:] if tail > 0 else []
    seen_ids: set = set()
    merged: list[dict] = []
    for item in [*head_slice, *tail_slice]:
        cid = item.get("id")
        if cid is not None and cid in seen_ids:
            continue
        if cid is not None:
            seen_ids.add(cid)
        merged.append(item)
    return merged, True


def fetch_issue_comments_window(
    owner: str,
    repo_name: str,
    issue_number: int,
    total_count: int,
    token: str | None,
    head: int = 5,
    tail: int = 25,
) -> tuple[list[dict], int, bool]:
    base_url = f"https://api.github.com/repos/{owner}/{repo_name}/issues/{issue_number}/comments"
    if total_count <= 100:
        raw = gh_get_json(f"{base_url}?per_page=100&page=1", token=token)
        items = [c for c in raw if isinstance(c, dict)]
        window, truncated = select_comment_window(items, head=head, tail=tail)
        return window, max(total_count, len(items)), truncated

    first_page = [c for c in gh_get_json(f"{base_url}?per_page=100&page=1", token=token) if isinstance(c, dict)]
    last_page_num = max(2, (total_count + 99) // 100)
    last_page = [
        c for c in gh_get_json(f"{base_url}?per_page=100&page={last_page_num}", token=token) if isinstance(c, dict)
    ]
    # If the final page is sparse (e.g. 105 total comments), pull the previous page too.
    if len(last_page) < tail:
        if last_page_num == 2:
            prev_page = first_page
        else:
            prev_page = [
                c
                for c in gh_get_json(f"{base_url}?per_page=100&page={last_page_num - 1}", token=token)
                if isinstance(c, dict)
            ]
        tail_source = [*prev_page, *last_page]
    else:
        tail_source = last_page

    combined = [*first_page[:head], *tail_source[-tail:]]
    window, _ = select_comment_window(combined, head=head, tail=tail)
    return window, total_count, True


def compact_issue(item: dict) -> dict:
    labels = [
        lbl["name"] if isinstance(lbl, dict) else str(lbl)
        for lbl in item.get("labels", [])
    ]
    return {
        "number": item["number"],
        "state": item.get("state", ""),
        "state_reason": item.get("state_reason"),
        "title": (item.get("title") or "")[:200],
        "labels": labels[:10],
        "created_at": item.get("created_at"),
        "closed_at": item.get("closed_at"),
        "url": item.get("html_url", ""),
        "body_excerpt": (item.get("body") or "")[:260],
    }


def gh_get_json(url: str, token: str | None = None, timeout: int = 20):
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "komari-issue-triage/1.0",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def download_safe_images(
    urls: list[str],
    images_dir: Path,
    max_bytes: int,
    timeout: int = 20,
) -> list[dict]:
    if not urls:
        return []
    images_dir.mkdir(parents=True, exist_ok=True)
    opener = urllib.request.build_opener(SafeRedirectHandler())
    saved: list[dict] = []
    for idx, url in enumerate(urls, start=1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "komari-issue-triage/1.0"})
            with opener.open(req, timeout=timeout) as resp:
                data = resp.read(max_bytes + 1)
            if len(data) > max_bytes:
                print(f"Skipping oversized image #{idx} (> {max_bytes} bytes)")
                continue
            ext = detect_image_extension(data)
            if not ext:
                print(f"Skipping unsupported image format #{idx}")
                continue
            filename = f"image-{idx:02d}.{ext}"
            out_path = images_dir / filename
            out_path.write_bytes(data)
            saved.append({"path": f".triage-context/images/{filename}", "bytes": len(data)})
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            print(f"Image #{idx} unavailable: {exc}")
    return saved


def clone_repo_readonly(owner: str, repo_name: str, dest: Path, depth: int = 30) -> None:
    if dest.exists():
        return
    url = f"https://github.com/{owner}/{repo_name}.git"
    subprocess.run(
        ["git", "clone", "--depth", str(depth), "--no-tags", url, str(dest)],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )


def git_recent_commits(repo_dir: Path, limit: int = 20) -> list[str]:
    if not (repo_dir / ".git").exists():
        return []
    result = subprocess.run(
        ["git", "-C", str(repo_dir), "log", f"-n{limit}", "--oneline"],
        check=False,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        return []
    return [line.strip() for line in result.stdout.splitlines() if line.strip()][:limit]


def fetch_latest_releases(owner: str, repo_name: str, token: str | None, limit: int = 5) -> list[dict]:
    try:
        items = gh_get_json(
            f"https://api.github.com/repos/{owner}/{repo_name}/releases?per_page={limit}",
            token=token,
        )
        return [
            {
                "tag_name": r.get("tag_name", ""),
                "published_at": r.get("published_at"),
                "prerelease": bool(r.get("prerelease")),
            }
            for r in items
            if isinstance(r, dict)
        ]
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return []


def fetch_related_issues(
    owner: str,
    repo_name: str,
    target_number: int,
    title: str,
    human_texts: list[str],
    token: str | None,
    recent_limit: int = 40,
    search_limit: int = 15,
) -> tuple[list[dict], list[dict], list[dict], list[int]]:
    recent: list[dict] = []
    referenced: list[dict] = []
    seen: set[int] = {target_number}

    ref_numbers = extract_referenced_issue_numbers(human_texts, owner, repo_name, target_number)
    for num in ref_numbers:
        try:
            item = gh_get_json(
                f"https://api.github.com/repos/{owner}/{repo_name}/issues/{num}",
                token=token,
            )
            if isinstance(item, dict) and "pull_request" not in item:
                seen.add(num)
                referenced.append(compact_issue(item))
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            continue

    try:
        raw_recent = gh_get_json(
            f"https://api.github.com/repos/{owner}/{repo_name}/issues"
            f"?state=all&sort=updated&direction=desc&per_page={recent_limit}",
            token=token,
        )
        for item in raw_recent:
            if not isinstance(item, dict) or "pull_request" in item:
                continue
            num = item.get("number")
            if not isinstance(num, int) or num in seen:
                continue
            seen.add(num)
            recent.append(compact_issue(item))
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        print(f"Recent issues unavailable: {exc}")

    similar: list[dict] = []
    keywords = extract_keywords(title)
    if keywords:
        if len(keywords) == 1:
            query = f"repo:{owner}/{repo_name} is:issue {keywords[0]}"
        else:
            joined = " OR ".join(keywords[:3])
            query = f"repo:{owner}/{repo_name} is:issue ({joined})"
        encoded = urllib.parse.quote(query, safe="")
        try:
            search_resp = gh_get_json(
                f"https://api.github.com/search/issues?q={encoded}&per_page={search_limit}",
                token=token,
            )
            for item in search_resp.get("items", []):
                if not isinstance(item, dict) or "pull_request" in item:
                    continue
                num = item.get("number")
                if not isinstance(num, int) or num in seen:
                    continue
                seen.add(num)
                similar.append(compact_issue(item))
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            print(f"Similar issues search unavailable: {exc}")

    known_numbers = sorted(n for n in seen if n != target_number)
    return referenced, recent, similar, known_numbers


def build_context(
    *,
    owner: str,
    repo: str,
    related_repos: list[str],
    issue_number: int,
    token: str | None,
    context_dir: Path,
    repo_guide_path: Path | None = None,
    max_images: int = 4,
    max_image_bytes: int = 5 * 1024 * 1024,
    skip_clone: bool = False,
    skip_images: bool = False,
) -> dict:
    repos_dir = context_dir / "repos"
    repos_dir.mkdir(parents=True, exist_ok=True)

    recent_commits: dict[str, list[str]] = {}
    latest_releases: dict[str, list[dict]] = {}
    for name in [repo, *related_repos]:
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", name):
            raise ValueError(f"Invalid repository name: {name}")
        dest = repos_dir / name
        if not skip_clone:
            clone_repo_readonly(owner, name, dest)
        recent_commits[name] = git_recent_commits(dest, limit=20)
        latest_releases[name] = fetch_latest_releases(owner, name, token, limit=5)

    issue = gh_get_json(
        f"https://api.github.com/repos/{owner}/{repo}/issues/{issue_number}",
        token=token,
    )
    comments_total = int(issue.get("comments") or 0)
    comments, comments_total, comments_truncated = fetch_issue_comments_window(
        owner, repo, issue_number, comments_total, token, head=5, tail=25
    )

    body = issue.get("body") or ""
    human_texts = [body] + [
        c.get("body") or ""
        for c in comments
        if isinstance(c, dict)
        and (c.get("user") or {}).get("type") != "Bot"
        and "<!-- komari-issue-triage:v1:" not in (c.get("body") or "")
    ]

    local_images: list[dict] = []
    if not skip_images and max_images > 0:
        img_urls = extract_image_urls(human_texts, limit=max_images)
        local_images = download_safe_images(img_urls, context_dir / "images", max_image_bytes)

    referenced_issues, recent_issues, similar_issues, known_numbers = fetch_related_issues(
        owner, repo, issue_number, issue.get("title") or "", human_texts, token
    )

    repo_guide = ""
    if repo_guide_path and repo_guide_path.is_file():
        repo_guide = repo_guide_path.read_text(encoding="utf-8")[:6000]

    payload = {
        "owner": owner,
        "repo": repo,
        "number": issue["number"],
        "url": issue.get("html_url", ""),
        "title": (issue.get("title") or "")[:300],
        "author": (issue.get("user") or {}).get("login", ""),
        "labels": [
            l["name"] if isinstance(l, dict) else str(l)
            for l in issue.get("labels", [])
        ],
        "state": issue.get("state", ""),
        "created_at": issue.get("created_at"),
        "updated_at": issue.get("updated_at"),
        "body": body[:16000],
        "comments_total": comments_total,
        "comments_truncated": comments_truncated,
        "comments": [
            {
                "id": c.get("id"),
                "author": (c.get("user") or {}).get("login", ""),
                "author_association": c.get("author_association", ""),
                "type": (c.get("user") or {}).get("type", ""),
                "created_at": c.get("created_at"),
                "body": (c.get("body") or "")[:3500],
            }
            for c in comments
            if isinstance(c, dict)
        ],
        "local_images": local_images,
        "repo_guide": repo_guide,
        "latest_releases": latest_releases,
        "recent_commits": recent_commits,
        "referenced_issues": referenced_issues,
        "recent_issues": recent_issues,
        "similar_issues": similar_issues,
        "known_issue_numbers": known_numbers,
    }
    (context_dir / "issue.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return payload


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--owner", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--related", default="[]")
    parser.add_argument("--issue", type=int, required=True)
    parser.add_argument("--context-dir", default=".triage-context")
    parser.add_argument("--guide-dir", default="config/repo-guides")
    parser.add_argument("--max-images", type=int, default=4)
    parser.add_argument("--max-image-bytes", type=int, default=5 * 1024 * 1024)
    parser.add_argument("--skip-clone", action="store_true")
    parser.add_argument("--skip-images", action="store_true")
    args = parser.parse_args()

    related_repos = json.loads(args.related)
    if not isinstance(related_repos, list) or not all(isinstance(r, str) for r in related_repos):
        raise SystemExit("--related must be a JSON array of repo names")

    guide_path = Path(args.guide_dir) / f"{args.repo}.md"
    payload = build_context(
        owner=args.owner,
        repo=args.repo,
        related_repos=related_repos,
        issue_number=args.issue,
        token=os.getenv("GH_READ_TOKEN") or os.getenv("GITHUB_TOKEN"),
        context_dir=Path(args.context_dir),
        repo_guide_path=guide_path,
        max_images=args.max_images,
        max_image_bytes=args.max_image_bytes,
        skip_clone=args.skip_clone,
        skip_images=args.skip_images,
    )
    print(
        f"Prepared {args.repo}#{args.issue}: "
        f"{len(payload['referenced_issues'])} referenced + {len(payload['recent_issues'])} recent + {len(payload['similar_issues'])} similar issues, "
        f"{len(payload['local_images'])} image(s)."
    )


if __name__ == "__main__":
    main()
