import socket
import unittest

from source_engine import SourceEngineError, validate_source_url


def public_resolver(host, port, type=None):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]


def private_resolver(host, port, type=None):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]


class SourceUrlValidationTests(unittest.TestCase):
    def test_accepts_allowlisted_public_https_host(self):
        value = validate_source_url(
            "https://media.example.org/video.mp4", ["example.org"],
            resolver=public_resolver,
        )
        self.assertEqual(value, "https://media.example.org/video.mp4")

    def test_rejects_non_https(self):
        with self.assertRaises(SourceEngineError):
            validate_source_url("http://media.example.org/video.mp4",
                                ["example.org"], resolver=public_resolver)

    def test_rejects_non_allowlisted_host(self):
        with self.assertRaises(SourceEngineError):
            validate_source_url("https://not-allowed.test/video.mp4",
                                ["example.org"], resolver=public_resolver)

    def test_rejects_private_dns_destination(self):
        with self.assertRaises(SourceEngineError):
            validate_source_url("https://media.example.org/video.mp4",
                                ["example.org"], resolver=private_resolver)

    def test_rejects_embedded_credentials(self):
        with self.assertRaises(SourceEngineError):
            validate_source_url("https://user:pass@media.example.org/video.mp4",
                                ["example.org"], resolver=public_resolver)


if __name__ == "__main__":
    unittest.main()
