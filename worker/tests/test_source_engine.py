import json
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import source_engine
from source_engine import (
    SourceEngineError,
    parse_allowed_hosts,
    upload_source_to_supabase,
    validate_source_url,
)


def public_resolver(host, port, type=None):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]


def private_resolver(host, port, type=None):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]


class FakeResponse:
    def raise_for_status(self):
        return None


class FakeSession:
    def __init__(self):
        self.posts = []

    def post(self, url, headers, data, timeout):
        self.posts.append({
            "url": url,
            "headers": headers,
            "data": data,
            "timeout": timeout,
        })
        return FakeResponse()


class SourceEngineTests(unittest.TestCase):
    def test_parse_allowed_hosts(self):
        self.assertEqual(parse_allowed_hosts(" media.example.org,cdn.example.net "),
                         {"media.example.org", "cdn.example.net"})

    def test_accepts_allowlisted_public_https_host(self):
        value = validate_source_url("https://media.example.org/video.mp4",
                                    ["example.org"], public_resolver)
        self.assertEqual(value, "https://media.example.org/video.mp4")

    def test_rejects_non_https(self):
        with self.assertRaises(SourceEngineError):
            validate_source_url("http://media.example.org/video.mp4",
                                ["example.org"], public_resolver)

    def test_rejects_unlisted_host(self):
        with self.assertRaises(SourceEngineError):
            validate_source_url("https://other.test/video.mp4",
                                ["example.org"], public_resolver)

    def test_rejects_suffix_spoofed_host(self):
        with self.assertRaises(SourceEngineError):
            validate_source_url("https://notexample.org/video.mp4",
                                ["example.org"], public_resolver)

    def test_rejects_private_dns(self):
        with self.assertRaises(SourceEngineError):
            validate_source_url("https://media.example.org/video.mp4",
                                ["example.org"], private_resolver)

    def test_rejects_credentials_and_nonstandard_ports(self):
        for url in ("https://user:pass@media.example.org/a.mp4",
                    "https://media.example.org:8443/a.mp4"):
            with self.subTest(url=url), self.assertRaises(SourceEngineError):
                validate_source_url(url, ["example.org"], public_resolver)

    def test_upload_writes_manifest_after_all_parts(self):
        session = FakeSession()
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "sample.mp4"
            source.write_bytes(b"0123456789")
            with patch.object(source_engine, "CHUNK_SIZE", 4):
                result = upload_source_to_supabase(
                    source, "user-123", "job-456",
                    "https://project.supabase.co", "service-secret",
                    session=session,
                )

        self.assertEqual(result["parts"], 3)
        self.assertEqual(len(session.posts), 4)
        self.assertTrue(session.posts[0]["url"].endswith(
            "/user-123/job-456/source.parts/part-00.mp4"))
        self.assertTrue(session.posts[2]["url"].endswith(
            "/user-123/job-456/source.parts/part-02.mp4"))
        manifest_post = session.posts[-1]
        self.assertTrue(manifest_post["url"].endswith(
            "/user-123/job-456/source.manifest.json"))
        manifest = json.loads(manifest_post["data"].decode("utf-8"))
        self.assertEqual(manifest["size"], 10)
        self.assertEqual(len(manifest["chunks"]), 3)
        self.assertEqual(manifest["version"], 1)


if __name__ == "__main__":
    unittest.main()
