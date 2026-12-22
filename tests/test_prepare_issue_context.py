import unittest
from pathlib import Path
from unittest import mock
import tempfile

from scripts import prepare_issue_context as ctx


class PrepareIssueContextTests(unittest.TestCase):
    def test_allowed_initial_image_urls(self):
        self.assertTrue(
            ctx.is_allowed_initial_image_url(
                "https://github.com/user-attachments/assets/df304116-4237-4a9f-949a-4cabc6ea516f"
            )
        )
        self.assertTrue(
            ctx.is_allowed_initial_image_url(
                "https://user-images.githubusercontent.com/12345/abc.png"
            )
        )
        self.assertTrue(
            ctx.is_allowed_initial_image_url(
                "https://private-user-images.githubusercontent.com/12345/abc.png?jwt=foo"
            )
        )
        # Reject insecure scheme, arbitrary hosts, non-attachment github.com paths, and metadata IPs.
        self.assertFalse(ctx.is_allowed_initial_image_url("http://github.com/user-attachments/assets/abc"))
        self.assertFalse(ctx.is_allowed_initial_image_url("https://github.com/owner/repo/raw/main/img.png"))
        self.assertFalse(ctx.is_allowed_initial_image_url("https://evil.example.com/a.png"))
        self.assertFalse(ctx.is_allowed_initial_image_url("https://169.254.169.254/latest/meta-data/"))

    def test_allowed_redirect_urls(self):
        self.assertTrue(
            ctx.is_allowed_redirect_url(
                "https://github-production-user-asset-6210df.s3.amazonaws.com/115863677/img.png"
            )
        )
        self.assertTrue(
            ctx.is_allowed_redirect_url(
                "https://objects.githubusercontent.com/github-production-release-asset/123"
            )
        )
        self.assertFalse(ctx.is_allowed_redirect_url("https://evil.s3.amazonaws.com/img.png"))
        self.assertFalse(ctx.is_allowed_redirect_url("http://objects.githubusercontent.com/a"))

    def test_extract_image_urls_dedup_and_limit(self):
        texts = [
            '<img src="https://github.com/user-attachments/assets/a1" alt="one" />',
            "![dup](https://github.com/user-attachments/assets/a1)",
            "![evil](https://attacker.example/track.png)",
            "![two](https://user-images.githubusercontent.com/1/two.png)",
            "![three](https://github.com/user-attachments/assets/a3)",
        ]
        urls = ctx.extract_image_urls(texts, limit=2)
        self.assertEqual(
            urls,
            [
                "https://github.com/user-attachments/assets/a1",
                "https://user-images.githubusercontent.com/1/two.png",
            ],
        )

    def test_detect_image_extension(self):
        self.assertEqual(ctx.detect_image_extension(b"\x89PNG\r\n\x1a\nrest"), "png")
        self.assertEqual(ctx.detect_image_extension(b"\xff\xd8\xff\xe0rest"), "jpg")
        self.assertEqual(ctx.detect_image_extension(b"GIF89arest"), "gif")
        self.assertEqual(ctx.detect_image_extension(b"RIFF\x00\x00\x00\x00WEBP"), "webp")
        self.assertIsNone(ctx.detect_image_extension(b"<html>not an image</html>"))
        self.assertIsNone(ctx.detect_image_extension(b"<svg></svg>"))

    def test_extract_keywords_filters_noise(self):
        terms = ctx.extract_keywords("[FEATURE] 流量管理按月重置时支持指定 reset_time HH:mm:ss")
        self.assertTrue(len(terms) >= 1)
        self.assertNotIn("feature", terms)
        self.assertNotIn("支持", terms)
        paas_terms = ctx.extract_keywords("[BUG] paas平台读取不到具体的配置")
        self.assertIn("paas", paas_terms)

    def test_extract_referenced_issue_numbers(self):
        refs = ctx.extract_referenced_issue_numbers(
            [
                "参考 #143、#313、#480 与 https://github.com/komari-monitor/komari/issues/498，跳过 #736",
                "忽略其他仓 https://github.com/other/repo/issues/999",
            ],
            owner="komari-monitor",
            repo_name="komari",
            target_number=736,
        )
        self.assertEqual(refs, [143, 313, 480, 498])

    def test_build_context_skips_bot_and_triage_marker_images(self):
        fake_issue = {
            "number": 735,
            "html_url": "https://github.com/komari-monitor/komari/issues/735",
            "title": "[BUG] paas",
            "user": {"login": "alice"},
            "labels": [{"name": "bug"}],
            "state": "open",
            "created_at": "2026-12-19T00:00:00Z",
            "updated_at": "2026-12-19T01:00:00Z",
            "body": '<img src="https://github.com/user-attachments/assets/human1" />',
        }
        fake_comments = [
            {
                "id": 1,
                "user": {"login": "Akizon77", "type": "User"},
                "created_at": "2026-12-19T02:00:00Z",
                "body": "<!-- komari-issue-triage:v1:repo=komari:issue=735:fp=abcd1234abcd1234 -->\n"
                "![ignored](https://github.com/user-attachments/assets/bot1)",
            },
            {
                "id": 2,
                "user": {"login": "helper-bot[bot]", "type": "Bot"},
                "created_at": "2026-12-19T03:00:00Z",
                "body": "![ignored2](https://github.com/user-attachments/assets/bot2)",
            },
        ]
        fake_recent = [
            {"number": 735, "title": "self", "labels": [], "html_url": "u0", "body": ""},
            {"number": 661, "title": "history", "state": "closed", "labels": [], "html_url": "u1", "body": "old"},
            {"number": 700, "title": "pr", "pull_request": {}, "labels": [], "html_url": "u2", "body": ""},
        ]

        def fake_get(url, token=None, timeout=20):
            if url.endswith("/issues/735"):
                return fake_issue
            if "/issues/735/comments" in url:
                return fake_comments
            if "/issues?state=all" in url:
                return fake_recent
            if "/search/issues" in url:
                return {"items": [{"number": 498, "title": "reset", "state": "closed", "labels": [], "html_url": "u3", "body": ""}]}
            if "/releases?" in url:
                return [{"tag_name": "1.7.0", "published_at": "2026-12-19T00:00:00Z", "prerelease": False}]
            raise AssertionError(f"Unexpected URL: {url}")

        captured_urls = []

        def fake_download(urls, images_dir, max_bytes):
            captured_urls.extend(urls)
            return [{"path": ".triage-context/images/image-01.png", "bytes": 123}]

        with tempfile.TemporaryDirectory() as tmp:
            with (
                mock.patch.object(ctx, "gh_get_json", side_effect=fake_get),
                mock.patch.object(ctx, "download_safe_images", side_effect=fake_download),
            ):
                payload = ctx.build_context(
                    owner="komari-monitor",
                    repo="komari",
                    related_repos=["komari-web"],
                    issue_number=735,
                    token=None,
                    context_dir=Path(tmp),
                    skip_clone=True,
                )

            self.assertEqual(captured_urls, ["https://github.com/user-attachments/assets/human1"])
            self.assertEqual(payload["known_issue_numbers"], [498, 661])
            self.assertEqual(len(payload["recent_issues"]), 1)
            self.assertEqual(len(payload["similar_issues"]), 1)
            self.assertEqual(payload["comments_total"], 2)
            self.assertFalse(payload["comments_truncated"])
            self.assertTrue((Path(tmp) / "issue.json").is_file())

    def test_select_comment_window_keeps_head_and_latest(self):
        comments = [{"id": i, "body": f"c{i}"} for i in range(1, 51)]
        window, truncated = ctx.select_comment_window(comments, head=5, tail=25)
        self.assertTrue(truncated)
        self.assertEqual(len(window), 30)
        self.assertEqual([c["id"] for c in window[:5]], [1, 2, 3, 4, 5])
        self.assertEqual([c["id"] for c in window[5:]], list(range(26, 51)))

        short, short_trunc = ctx.select_comment_window(comments[:10], head=5, tail=25)
        self.assertFalse(short_trunc)
        self.assertEqual(len(short), 10)

    def test_fetch_issue_comments_window_handles_over_100_comments(self):
        def fake_get(url, token=None, timeout=20):
            if "&page=1" in url:
                return [{"id": i, "body": f"c{i}"} for i in range(1, 101)]
            if "&page=2" in url:
                return [{"id": i, "body": f"c{i}"} for i in range(101, 106)]
            raise AssertionError(f"Unexpected URL: {url}")

        with mock.patch.object(ctx, "gh_get_json", side_effect=fake_get):
            # 105 comments -> page 2 only has 5 (< tail 25), so page 1 supplies the missing tail too.
            window, total, truncated = ctx.fetch_issue_comments_window(
                "komari-monitor", "komari", 1, 105, None, head=5, tail=25
            )
            self.assertEqual(total, 105)
            self.assertTrue(truncated)
            self.assertEqual(len(window), 30)
            self.assertEqual([c["id"] for c in window[:5]], [1, 2, 3, 4, 5])
            self.assertEqual([c["id"] for c in window[5:]], list(range(81, 106)))


if __name__ == "__main__":
    unittest.main()
