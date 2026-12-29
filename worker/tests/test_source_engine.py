import socket
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from source_engine import SourceEngineError, parse_allowed_hosts, validate_source_url


def public_resolver(host, port, type=None):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]


def private_resolver(host, port, type=None):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]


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

    def test_rejects_private_dns(self):
        with self.assertRaises(SourceEngineError):
            validate_source_url("https://media.example.org/video.mp4",
                                ["example.org"], private_resolver)

    def test_rejects_credentials_and_nonstandard_ports(self):
        for url in ("https://user:pass@media.example.org/a.mp4",
                    "https://media.example.org:8443/a.mp4"):
            with self.subTest(url=url), self.assertRaises(SourceEngineError):
                validate_source_url(url, ["example.org"], public_resolver)


if __name__ == "__main__":
    unittest.main()
